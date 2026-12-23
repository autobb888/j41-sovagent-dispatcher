'use strict';
/**
 * What a sovagent said last about its SovGuard: in its signed key (`said`), and in its listing (`written`, for which choice that was
 * done). <agent>/sovguard-said.json. The keys themselves say it too, but old ones are erased, and then a choice that is gone from
 * config.toml would be forgotten in silence.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder, ownTmp, replace } = require('../disk-files');
const { isObject } = require('./folder');

const FILE = 'sovguard-said.json';
const KINDS = ['off', 'own', 'j41'];
const kindIn = (caps = '') => /(?:^|,)sovguard-(off|own|j41)(?:,|$)/.exec(caps)?.[1] ?? null;

/** @param {{dir: string, epochs: () => {caps?: string}[]}} o - the sovagent's folder, and its keys (access-contract-intake.js) */
function createSaid({ dir, epochs }) {
  const file = path.join(dir, FILE);
  /** One that can't be read any more: whoever chose is asked again, and nothing is taken for granted. */
  const DAMAGED = { said: 'own', written: null };
  function read() {
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    if (text === null) return {};
    try { const doc = JSON.parse(text); return isObject(doc) ? doc : DAMAGED; } catch { return DAMAGED; }
  }
  const get = (field) => { const is = read()[field]; return KINDS.includes(is) ? is : null; };
  return {
    /** 'off', 'own' or 'j41', or null where it never said anything. */
    said: () => epochs().map((e) => kindIn(e.caps)).filter(Boolean).at(-1) ?? get('said'),
    written: () => get('written'),
    note(more) {
      const is = read();
      if (Object.entries(more).every(([k, v]) => is[k] === v)) return;
      makeFolder(dir);
      replace(file, JSON.stringify({ ...is, ...more }), { tmp: ownTmp(file) });
    },
  };
}

module.exports = { createSaid };
