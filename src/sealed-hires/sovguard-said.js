'use strict';
/**
 * What a sovagent said last about its SovGuard: in its signed key (`said`), and in its listing (`written`, for which choice that was
 * done). <agent>/sovguard-said.json. The keys themselves say it too, but old ones are erased, and then a choice that is gone from
 * config.toml would be forgotten in silence.
 *
 * And what it had entered for its last order (`bought`), and whether setup asked about that (`asked`): <agent>/sovguard-bought.json. That is a
 * file of its own, because commands write it beside a running dispatcher.
 *
 * And whether what its key says was entered here (`selling`), or came from its listing: <agent>/sovguard-entered.json. The running dispatcher and
 * `j41-dispatcher sovguard` both write that, so nothing else is in it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder, ownTmp, replace } = require('../disk-files');
const { isObject } = require('./folder');

const FILE = 'sovguard-said.json';
const BOUGHT = 'sovguard-bought.json';
const ENTERED = 'sovguard-entered.json';
const KINDS = ['off', 'own', 'j41'];
const kindIn = (caps = '') => /(?:^|,)sovguard-(off|own|j41)(?:,|$)/.exec(caps)?.[1] ?? null;

/** A few words in a file. `damaged`: what counts where it can't be read any more. */
function notesIn(dir, name, damaged) {
  const file = path.join(dir, name);
  function read() {
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    if (text === null) return {};
    try { const doc = JSON.parse(text); return isObject(doc) ? doc : damaged; } catch { return damaged; }
  }
  return {
    read,
    kind: (field) => { const is = read()[field]; return KINDS.includes(is) ? is : null; },
    note(more) {
      const is = read();
      if (Object.entries(more).every(([k, v]) => (is[k] ?? null) === v)) return;
      makeFolder(dir);
      replace(file, JSON.stringify({ ...is, ...more }), { tmp: ownTmp(file) });
    },
  };
}

/** @param {{dir: string, epochs: () => {caps?: string}[]}} o - the sovagent's folder, and its keys (access-contract-intake.js) */
function createSaid({ dir, epochs }) {
  // One that can't be read any more: whoever chose is asked again, and nothing is taken for granted.
  const selling = notesIn(dir, FILE, { said: 'own', written: null });
  const buying = notesIn(dir, BOUGHT, { bought: 'own' });
  const why = notesIn(dir, ENTERED, {});
  return {
    /** 'off', 'own' or 'j41', or null where it never said anything. */
    said: () => epochs().map((e) => kindIn(e.caps)).filter(Boolean).at(-1) ?? selling.kind('said'),
    written: () => selling.kind('written'),
    /** What was written into its offers of the buyers that it takes (other-side.js), or null. */
    writtenOtherSide: () => selling.read().otherSide ?? null,
    note: selling.note,
    /** Was that entered here? Null where nothing notes it: an older version said it, or the file is damaged. */
    wasEntered: () => { const is = why.read().selling; return typeof is === 'boolean' ? is : null; },
    noteEntered: (is) => why.note({ selling: is }),
    /** What was entered here for its last order: 'off', 'own' or 'j41', or null for nothing. */
    bought: () => buying.kind('bought'),
    noteBought: (kind) => buying.note({ bought: kind }),
    /** Did setup ask who checks what sellers send it? */
    wasAsked: () => buying.read().asked === true,
    noteAsked: () => buying.note({ asked: true }),
  };
}

module.exports = { createSaid };
