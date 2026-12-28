'use strict';
/**
 * Which way of signing is set, for the whole dispatcher (`[signing] mode` in config.toml): "light", our own code, or "full", the Verus node of this
 * dispatcher. Without a setting whoever has keys goes on signing light, as before there was a choice.
 */
const refuse = require('../node/refuse');

const MODES = ['light', 'full'];

/** @returns {{mode: 'light'|'full'|null, isChosen: boolean}} null: nobody has said it yet, and there is no key either */
function modeOf({ setting, hasKeys }) {
  if (!setting) return { mode: hasKeys ? 'light' : null, isChosen: false };
  if (!MODES.includes(setting)) throw refuse('SIGNING_MODE', `signing.mode "${setting}" isn't known: this version signs with "light" or "full".`);
  return { mode: setting, isChosen: true };
}

/** Who may sign with a key: the setting and its mark (marks.js) have to agree. Null: nobody. */
function whoSigns(mode, mark) {
  if (mode === 'light' && ['light', 'moving'].includes(mark)) return 'light';
  return mode === 'full' && mark === 'full' ? 'full' : null;
}

module.exports = { modeOf, whoSigns };
