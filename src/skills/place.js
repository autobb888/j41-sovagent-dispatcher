'use strict';
/**
 * Puts a skill into the folder where an AI has its skills: with one rename, or not at all. It is made ready outside of that folder, so an AI
 * that looks there meanwhile, or after this program was killed, finds a whole skill or none. A note says what is on its way, and the next
 * run puts right what a killed one left. What stands in the AI's folder and isn't a skill of ours, unchanged, is never touched.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { cleanUp, flushFolder, ifThere, makeFolder, replace } = require('../disk-files');
const { holdFile } = require('../file-lock');
const { untrusted } = require('../untrusted');
const { allSkills, changesIn, openSkill, readAbout, saveAbout, writeFiles } = require('./store');
const { skillsDir } = require('./withdrawn');

const no = (code, message) => ({ ok: false, code, message });
const noteFile = (dir) => path.join(skillsDir(dir), 'moving.json');
const isThere = (file) => ifThere(() => fs.lstatSync(file)) !== null;
const removeAll = (folder) => fs.rmSync(folder, { recursive: true, force: true });
/** The names that this program gives a folder on its way. Nothing else is ever removed. */
const ON_ITS_WAY = /^\.[a-z0-9-]+-[0-9a-f]{12}\.(new|old)$/;

/** What a killed run left: the skill of before goes back where nothing stands, and the rest goes away. */
function tidy(dir) {
  const text = ifThere(() => fs.readFileSync(noteFile(dir), 'utf8'));
  if (text === null) return;
  const { target, next, old } = JSON.parse(text);
  if (![next, old].every((folder) => ON_ITS_WAY.test(path.basename(folder)))) throw new Error(`${noteFile(dir)} says something else than this program writes. Move it away.`);
  if (isThere(old) && !isThere(target)) { fs.renameSync(old, target); flushFolder(path.dirname(target)); }
  removeAll(next);
  removeAll(old);
  fs.rmSync(noteFile(dir), { force: true });
}

/** What stands at the place now: {ok: true, before}, which is the skill of ours there or null, or why nothing may be put there. */
function placeNow(dir, target) {
  const stat = ifThere(() => fs.lstatSync(target));
  if (!stat) return { ok: true, before: null };
  const taken = () => no('PLACE_TAKEN', `${target} is there already, and this program didn't put it there. It stays as it is. Move it away first, or name another folder with --to.`);
  if (!stat.isDirectory()) return taken();
  let changes = null;
  for (const about of allSkills(dir).skills.filter((s) => s.added.some((a) => a.folder === target))) {
    const open = openSkill(dir, about);
    if (!open.ok) continue;
    const others = changesIn(target, open.list);
    if (!others) return { ok: true, before: about };
    if (!changes || others.length < changes.length) changes = others;
  }
  if (!changes) return taken();
  return no('SKILL_CHANGED', `Something in ${target} was changed since this skill was added: ${changes.slice(0, 5).map((name) => untrusted(name, 200)).join(', ')}${changes.length > 5 ? ', and more' : ''}. `
    + 'It stays as it is. Move it away first: then nothing of it is lost.');
}

/** Two renames at most. False where this folder is on another disk than the target. */
function moveIn({ dir, target, files, before, by, isLast }) {
  const name = path.join(by, `.${path.basename(target)}-${crypto.randomBytes(6).toString('hex')}`);
  const [next, old] = [`${name}.new`, `${name}.old`];
  replace(noteFile(dir), JSON.stringify({ target, next, old }));
  let isOut = false;
  try {
    writeFiles(next, files, { file: 0o644, folder: 0o755 }); // whoever runs the AI may read it, and nobody can start it
    if (before) { fs.renameSync(target, old); isOut = true; }
    fs.renameSync(next, target);
  } catch (e) {
    if (isOut) cleanUp(() => fs.renameSync(old, target));
    cleanUp(() => tidy(dir));
    if (e.code === 'EXDEV' || (isLast && ['EACCES', 'EPERM', 'EROFS'].includes(e.code))) return false;
    throw e;
  }
  flushFolder(path.dirname(target));
  tidy(dir);
  return true;
}

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {string} o.sha256 - which package of the store
 * @param {string} o.target - the skill's own folder, in the AI's
 * @param {string|null} [o.seen] - the package that the person was told is there, null for none: if it is another one now, nothing happens
 * @returns {Promise<{ok: true, isThere?: boolean, before: object|null} | {ok: false, code: string, message: string}>}
 */
async function placeSkill({ dir, sha256, target, seen }) {
  const unlock = await holdFile(path.join(skillsDir(dir), 'moving.lock'), { timeoutMs: 10_000, staleMs: 50 });
  if (!unlock) return no('SKILL_IN_USE', 'Another program is adding a skill just now. Run this again in a minute.');
  try {
    tidy(dir);
    const about = readAbout(dir, sha256);
    const open = openSkill(dir, about);
    if (!open.ok) return open;
    const place = placeNow(dir, target);
    if (!place.ok) return place;
    const { before } = place;
    if (seen !== undefined && (before?.sha256 ?? null) !== seen) return no('PLACE_CHANGED', `${target} has changed since you were asked. Run this again.`);
    if (before?.sha256 === sha256) return { ok: true, isThere: true, before };
    // First it is written down: a folder that this program filled and doesn't know of would never be warned about.
    saveAbout(dir, { ...about, added: [...about.added.filter((a) => a.folder !== target), { folder: target, at: new Date().toISOString() }] });
    const store = path.join(skillsDir(dir), 'moving');
    makeFolder(store);
    const isIn = [store, path.dirname(path.dirname(target))].some((by, i) => moveIn({ dir, target, files: open.files, before, by, isLast: i === 1 }));
    if (!isIn) return no('OTHER_DISK', `${path.dirname(target)} is on a disk of its own, and there a skill can't be put in one step. Name a folder on the disk of ${dir}.`);
    for (const other of allSkills(dir).skills.filter((s) => s.sha256 !== sha256 && s.added.some((a) => a.folder === target))) {
      saveAbout(dir, { ...other, added: other.added.filter((a) => a.folder !== target) });
    }
    return { ok: true, before };
  } finally { unlock(); }
}

module.exports = { placeNow, placeSkill, tidy };
