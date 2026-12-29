'use strict';
/**
 * `other-state.json` beside a sovagent's keys.json: Junction41 gave another state of its VerusID than the chain has (node-identity.js). It is there until the
 * two say the same again, and `status` and `signing` say it.
 */
const fs = require('node:fs');
const path = require('node:path');
const files = require('../disk-files');

const fileOf = (dir) => path.join(dir, 'other-state.json');

/** Keeps the sentence, or drops it with null. It is only for telling: nothing may stop because it can't be kept. */
function note(dir, message) {
  try {
    if (message === null) fs.rmSync(fileOf(dir), { force: true });
    else files.replace(fileOf(dir), `${JSON.stringify({ at: Date.now(), message })}\n`, { tmp: files.ownTmp(fileOf(dir)) });
  } catch { /* the log has it too */ }
}

/** The sentence with its time, or null. */
function read(dir) {
  try {
    const { at, message } = JSON.parse(fs.readFileSync(fileOf(dir), 'utf8'));
    return typeof message === 'string' ? `${message} (${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : null;
  } catch { return null; }
}

module.exports = { note, read };
