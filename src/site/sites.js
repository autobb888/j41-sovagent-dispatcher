'use strict';
/**
 * On which websites a sovagent's chat is on: ~/.j41/dispatcher/sites.json, by the number that Junction41 gave the place. Without that
 * file, or with one that can't be read, none is. `site add` writes it (src/site-commands.js), and the dispatcher when it starts (present.js).
 *
 *   { "v": 1, "sites": { "<placement>": {
 *       "state": "on",                        anything else is off
 *       "agent": "agent-1", "listing": "Questions about apples",
 *       "origin": "https://shop.example",     the website: only there can the chat be shown
 *       "frame": "https://frame.example",     whose page shows it there: Junction41's, as it said itself
 *       "folder": "/home/me/apple-texts", "pages": "https://shop.example/help",     both may be missing
 *       "free": 5, "freeAll": 200 } } }       free questions in a day: for one visitor, and for all together
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ifThere, isMissing, makeFolder, ownTmp, replace } = require('../disk-files');
const { withFileLockSync } = require('../file-lock');
const NUMBERS = require('./page/numbers');

const HOME = () => path.join(os.homedir(), '.j41', 'dispatcher');
const fileOf = () => path.join(HOME(), 'sites.json');
const PLACEMENT = /^[A-Za-z0-9-]{8,64}$/;
const FREE = { free: { usual: NUMBERS.freeADay, most: NUMBERS.freeADayMost }, freeAll: { usual: NUMBERS.siteADay, most: NUMBERS.siteADayMost } };

const isThisComputer = ({ hostname }) => /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);

/** For whoever turns a chat on, before they do. */
const SOUL_IS_READ = 'Every visitor can get what stands in SOUL.md; put nothing secret there.';

/** An address without a path, as a browser names a website, or null. https; http only for this computer. It goes into a header, so nothing but letters, digits, dots and dashes. */
function originOf(text) {
  let u;
  try { u = new URL(text); } catch { return null; }
  const isSafe = u.protocol === 'https:' || (u.protocol === 'http:' && isThisComputer(u));
  return isSafe && /^https?:\/\/[a-z0-9.\-[\]:]+$/.test(u.origin) && [u.origin, `${u.origin}/`].includes(String(text).toLowerCase()) ? u.origin : null;
}

/** A whole address of pages, or null. */
function pagesOf(text) {
  try { const u = new URL(text); return originOf(u.origin) && !u.username && !u.password ? `${u.origin}${u.pathname}` : null; } catch { return null; }
}

/** Where a path really leads, its links followed; for one that isn't there, where it would be. */
function realOf(at) {
  try { return fs.realpathSync.native(at); } catch (e) {
    if (!isMissing(e) || at === path.dirname(at)) throw e;
    return path.join(realOf(path.dirname(at)), path.basename(at));
  }
}
const holds = (outer, inner) => { const way = path.relative(outer, inner); return way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way); };

/** May a folder be read for a website? `real`: where it really leads. Not where it lies in ~/.j41, nor where ~/.j41 lies in it: hires, keys and other sovagents are there. */
function isApart(real) {
  const ours = realOf(path.dirname(HOME()));
  return !holds(ours, real) && !holds(real, ours);
}

/** One place as the chat uses it, or a throw that says what isn't right. */
function checkSite(placement, raw) {
  const no = (why) => { throw new Error(why); };
  if (!PLACEMENT.test(placement)) no('its number isn\'t one that Junction41 gives');
  const { agent, listing, folder } = raw;
  if (typeof agent !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(agent) || agent.includes('..')) no('it names no sovagent');
  if (typeof listing !== 'string' || !listing.trim() || listing.length > 200) no('it names no listing');
  const origin = originOf(raw.origin) ?? no('its website has to be an address like https://shop.example, with nothing behind it');
  const frame = raw.frame == null ? null : originOf(raw.frame) ?? no('the address of the page that shows it isn\'t right');
  const pages = raw.pages == null ? null : pagesOf(raw.pages) ?? no('the address of its pages isn\'t right');
  if (folder != null) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) no('its folder has to be a whole path');
    let isFree;
    try { isFree = isApart(realOf(folder)); } catch (e) { no(`its folder can't be looked at (${e.code ?? e.name})`); }
    if (!isFree) no('its folder can\'t be one of the dispatcher\'s own (~/.j41), nor one that has it inside');
  }
  const numbers = Object.fromEntries(Object.entries(FREE).map(([name, { usual, most }]) => {
    const n = raw[name] ?? usual;
    return [name, Number.isInteger(n) && n >= 0 && n <= most ? n : no(`${name} has to be a number from 0 to ${most}`)];
  }));
  return { placement, isOn: raw.state === 'on', agent, listing: listing.trim(), origin, frame, folder: folder ?? null, pages, ...numbers };
}

/** All places: number → { site } or { why }. Throws where the file can't be read. */
function readSites() {
  const text = ifThere(() => fs.readFileSync(fileOf(), 'utf8'));
  const sites = text === null ? {} : JSON.parse(text)?.sites;
  if (!sites || typeof sites !== 'object' || Array.isArray(sites)) throw new Error('it has no "sites"');
  return new Map(Object.entries(sites).map(([placement, raw]) => {
    try { return [placement, { site: checkSite(placement, raw ?? {}) }]; } catch (e) { return [placement, { why: e.message }]; }
  }));
}

/** Changes the places in the file: `change` gets them as they stand there, by their number, and gives them back. Throws where the file can't be read, and leaves it. */
function changeSites(change) {
  const file = fileOf();
  makeFolder(path.dirname(file));
  return withFileLockSync(`${file}.lock`, () => {
    readSites();
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    const whole = text === null ? { v: 1, sites: {} } : JSON.parse(text);
    replace(file, `${JSON.stringify({ ...whole, sites: change({ ...whole.sites }) }, null, 2)}\n`, { tmp: ownTmp(file) });
  });
}

module.exports = { readSites, changeSites, checkSite, isApart, originOf, fileOf, SOUL_IS_READ };
