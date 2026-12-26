'use strict';
/**
 * The skills that this computer has: one folder for each package, `skills/<sha256>/`, with the package as it came (`package.zip`), its
 * files (`files/`) and what is known of it (`about.json`): who sold it, what they said it needs, and into which folders it was added.
 * Every edition stays, to go back to. Nothing in here is ever started, and no file may be.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DATASET_ID_RE } = require('../dataset-filter');
const { cleanUp, flushFolder, ifThere, makeFolder, ownTmp, replace, write } = require('../disk-files');
const { untrusted } = require('../untrusted');
const { hexOf, openPackage } = require('./package');
const { skillsDir } = require('./withdrawn');

const SHA256 = /^[0-9a-f]{64}$/;
const HOUR_MS = 3600_000;
const no = (code, message) => ({ ok: false, code, message });

const folderOf = (dir, sha256) => path.join(skillsDir(dir), sha256);

/** Writes the files of a package into a new folder. Their names were looked at when it was read; one that leads out of the folder is refused here once more. */
function writeFiles(folder, files, { file: mode, folder: folderMode }) {
  const made = new Set();
  const make = (at) => {
    if (made.has(at)) return;
    if (at !== folder) make(path.dirname(at));
    fs.mkdirSync(at, { mode: folderMode });
    fs.chmodSync(at, folderMode); // whatever this computer takes away by itself
    made.add(at);
  };
  make(folder);
  for (const { path: name, bytes } of files) {
    const file = path.join(folder, ...name.split('/'));
    if (!file.startsWith(folder + path.sep)) throw Object.assign(new Error(`${untrusted(name)} leads out of the folder`), { code: 'PATH' });
    make(path.dirname(file));
    write(file, bytes, 'wx'); // where a disk takes two names for one, nothing is written over
    fs.chmodSync(file, mode);
  }
  for (const at of made) flushFolder(at);
}

/** What programs put beside the files by themselves when a skill is used or looked at. */
const LEFTOVERS = new Set(['.DS_Store', 'Thumbs.db', '__pycache__']);

/** The files below a folder, as a list of files has them. A link counts as something that no package has. */
function listOnDisk(folder) {
  const files = [];
  const walk = (dir, above) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (LEFTOVERS.has(entry.name)) continue;
      const name = above + entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), `${name}/`);
      else if (!entry.isFile()) files.push({ path: name, size: 0, sha256: '' });
      else { const bytes = fs.readFileSync(path.join(dir, entry.name)); files.push({ path: name, size: bytes.length, sha256: hexOf(bytes) }); }
    }
  };
  walk(folder, '');
  return files;
}

/** Is a folder, file by file, that package? Null, or what isn't: `added`, `changed` and `missing` files. */
function changesIn(folder, { files }) {
  const [is, was] = [new Map(listOnDisk(folder).map((f) => [f.path, f])), new Map(files.map((f) => [f.path, f]))];
  const others = [...is.values()].filter((f) => was.get(f.path)?.sha256 !== f.sha256).map((f) => f.path);
  const missing = [...was.keys()].filter((name) => !is.has(name));
  return others.length + missing.length === 0 ? null : [...others, ...missing].sort();
}

// ── what is here ────────────────────────────────────────────────────────────

const aboutOf = (dir, sha256) => path.join(folderOf(dir, sha256), 'about.json');
function readAbout(dir, sha256) {
  const text = ifThere(() => fs.readFileSync(aboutOf(dir, sha256), 'utf8'));
  if (text === null) return null;
  const about = JSON.parse(text);
  if (about?.sha256 !== sha256 || !DATASET_ID_RE.test(about.id) || !Array.isArray(about.added)) throw new Error('it says something else');
  return about;
}

/** Every skill that is here, the newest first: {skills, damaged}. */
function allSkills(dir) {
  const skills = [];
  const damaged = [];
  for (const sha256 of (ifThere(() => fs.readdirSync(skillsDir(dir))) ?? []).filter((name) => SHA256.test(name))) {
    try { const about = readAbout(dir, sha256); if (about) skills.push(about); } catch { damaged.push(folderOf(dir, sha256)); }
  }
  return { skills: skills.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)), damaged };
}

/** The one that a person means: `<id>`, `<seller>/<id>` or its fingerprint. Of several editions the newest, if none is named. */
function findSkill(dir, what, { edition } = {}) {
  const at = what.lastIndexOf('/');
  const [seller, id] = at < 0 ? [null, what] : [what.slice(0, at), what.slice(at + 1)];
  const its = allSkills(dir).skills.filter((s) => (SHA256.test(what) ? s.sha256 === what : s.id === id && (seller === null || [s.seller, s.sellerName].includes(seller))))
    .filter((s) => edition === undefined || s.edition === edition);
  if (its.length === 0) return no('SKILL_NOT_HERE', `This computer has no skill ${untrusted(what, 100)}${edition === undefined ? '' : ` of edition ${edition}`}. Get it with: j41-dispatcher skill get <seller> <id>`);
  const sellers = [...new Set(its.map((s) => s.seller))];
  if (sellers.length > 1) return no('SKILL_OF_TWO', `Skills with this id are here from ${sellers.length} sellers. Say which one: ${sellers.map((s) => `${s}/${id}`).join(', ')}`);
  return { ok: true, about: its.sort((a, b) => b.edition - a.edition)[0] };
}

/** A package that is here, read anew and held against what is known of it: what openPackage gives. The disk may have changed it, or somebody else. */
function openSkill(dir, about) {
  const zip = ifThere(() => fs.readFileSync(path.join(folderOf(dir, about.sha256), 'package.zip')));
  const again = `Get it again: j41-dispatcher skill get ${about.seller} ${about.id}`;
  if (!zip || hexOf(zip) !== about.sha256) return no('SKILL_DAMAGED', `The package in ${folderOf(dir, about.sha256)} isn't the one that came. ${again}`);
  const open = openPackage(zip, { format: about.format });
  if (open.ok && open.list.sha256 !== about.filesSha256) return no('SKILL_DAMAGED', `What is known of this package doesn't fit it. ${again}`);
  return open;
}

/** Is the whole of it here, as it came? */
function isWhole(dir, about) {
  try {
    const open = openSkill(dir, about);
    return open.ok && changesIn(path.join(folderOf(dir, about.sha256), 'files'), open.list) === null;
  } catch { return false; }
}

const saveAbout = (dir, about) => replace(aboutOf(dir, about.sha256), JSON.stringify(about, null, 2), { tmp: ownTmp(aboutOf(dir, about.sha256)) });

/**
 * Lays a package that was looked at into its folder, in one step: another program sees all of it or nothing.
 * @param {{zip: Uint8Array, open: object, about: object}} o - `open` from openPackage
 * @returns {string} the folder
 */
function keepSkill(dir, { zip, open, about }) {
  const folder = folderOf(dir, about.sha256);
  makeFolder(skillsDir(dir));
  for (const name of fs.readdirSync(skillsDir(dir)).filter((n) => /^[0-9a-f]{64}\..*\.tmp$/.test(n))) { // of a run that was killed
    const left = path.join(skillsDir(dir), name);
    cleanUp(() => { if (Date.now() - fs.statSync(left).mtimeMs > HOUR_MS) fs.rmSync(left, { recursive: true, force: true }); });
  }
  let before = null;
  try { before = readAbout(dir, about.sha256); } catch { /* it is written anew */ }
  const all = { ...about, added: before?.added ?? [] };
  if (before && isWhole(dir, all)) { saveAbout(dir, all); return folder; }
  const tmp = `${folder}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(tmp, { mode: 0o700 });
    write(path.join(tmp, 'package.zip'), zip, 'wx');
    write(path.join(tmp, 'about.json'), JSON.stringify(all, null, 2), 'wx');
    writeFiles(path.join(tmp, 'files'), open.files, { file: 0o600, folder: 0o700 });
    flushFolder(tmp);
    fs.rmSync(folder, { recursive: true, force: true }); // a damaged one
    fs.renameSync(tmp, folder);
  } catch (e) {
    cleanUp(() => fs.rmSync(tmp, { recursive: true, force: true }));
    throw e;
  }
  flushFolder(skillsDir(dir));
  return folder;
}

module.exports = { allSkills, changesIn, findSkill, folderOf, isWhole, keepSkill, openSkill, readAbout, saveAbout, writeFiles };
