'use strict';
/**
 * `signing.json` beside a sovagent's keys.json: who signs with that key.
 *
 *   state     "light" (our own code), "moving" (on its way to the node, and until it is there our own code signs), or "full" (the Verus node)
 *   isGiven   the node may have the key. It is written before the node gets it, so a key that is in a node has no mark that says no.
 *
 * No file means light. One that can't be read or understood is "broken": nobody signs with that key until a person has said who does.
 */
const fs = require('node:fs');
const path = require('node:path');
const files = require('../disk-files');

const STATES = ['light', 'moving', 'full'];
const fileOf = (dir) => path.join(dir, 'signing.json');

/** @returns {{state: 'light'|'moving'|'full'|'broken', isGiven: boolean}} of the sovagent whose folder this is */
function readMark(dir) {
  try {
    const text = files.ifThere(() => fs.readFileSync(fileOf(dir), 'utf8'));
    if (text === null) return { state: 'light', isGiven: false };
    const { state, isGiven } = JSON.parse(text);
    if (STATES.includes(state) && typeof isGiven === 'boolean') return { state, isGiven };
  } catch { /* broken */ }
  return { state: 'broken', isGiven: true };
}

/** Changes what `patch` names, and returns the mark when the disk has it. One that is broken needs a new `state`. */
function writeMark(dir, patch) {
  const mark = { ...readMark(dir), ...patch };
  if (!STATES.includes(mark.state) || typeof mark.isGiven !== 'boolean') throw new Error(`A mark says who signs: state ${mark.state}, isGiven ${mark.isGiven}`);
  files.replace(fileOf(dir), `${JSON.stringify(mark)}\n`, { tmp: files.ownTmp(fileOf(dir)) });
  return mark;
}

module.exports = { readMark, writeMark };
