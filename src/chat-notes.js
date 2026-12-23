'use strict';
/**
 * What was sent in a job's chat without hearing whether it arrived. The same text again is then the same signed line, and
 * the seller's worker answers a line once (job-agent.js). The note has no text, only its hash.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { cleanUp, makeFolder, ownTmp, replace } = require('./disk-files');

/** A note that nobody asked for again. */
const OLD_MS = 7 * 24 * 3600 * 1000;

function chatNotes(dispatcherDir) {
  const dir = path.join(dispatcherDir, 'chat-notes');
  const fileOf = (jobId, buyer, text) => path.join(dir, `${crypto.createHash('sha256').update(JSON.stringify([jobId, buyer, text])).digest('hex')}.json`);
  return {
    /** {signature, timestamp} of the line, or null. */
    get(...line) {
      try {
        const { signature, timestamp } = JSON.parse(fs.readFileSync(fileOf(...line), 'utf8'));
        return signature && Number.isInteger(timestamp) ? { signature, timestamp } : null;
      } catch { return null; }
    },
    keep(...line) {
      const { signature, timestamp } = line.pop();
      const file = fileOf(...line);
      makeFolder(dir);
      for (const name of fs.readdirSync(dir)) cleanUp(() => { if (Date.now() - fs.statSync(path.join(dir, name)).mtimeMs > OLD_MS) fs.rmSync(path.join(dir, name)); });
      replace(file, JSON.stringify({ signature, timestamp }), { tmp: ownTmp(file) });
    },
    drop(...line) { cleanUp(() => fs.rmSync(fileOf(...line), { force: true })); },
  };
}

module.exports = { chatNotes };
