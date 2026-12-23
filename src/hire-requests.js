'use strict';
/**
 * `--request-id`: a program's own number for an order, so that the same command again makes no second hire. What was ordered with it
 * is written down before anybody hears of the order, in <sovagent>/hire-requests/, one small file for each number.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files');
const { holdFile } = require('./file-lock');

const ID = /^[\x21-\x7e]{1,200}$/;
/** Sealing an order and asking the chain about its seller takes seconds. */
const WAIT_MS = 30_000;

/** @param {string} agentDir - the sovagent's own folder */
function createRequests(agentDir) {
  const root = path.join(agentDir, 'hire-requests');
  const fileOf = (id) => path.join(root, `${createHash('sha256').update(id).digest('hex')}.json`);
  return {
    isId: (id) => ID.test(String(id)),
    /** What was written down for this number, or null. Throws where that can't be read: then nobody knows whether there was an order. */
    read(id) {
      const text = ifThere(() => fs.readFileSync(fileOf(id), 'utf8'));
      if (text === null) return null;
      let doc = null;
      try { doc = JSON.parse(text); } catch { /* below */ }
      if (doc?.v !== 1) throw Object.assign(new Error('what was ordered with this --request-id can\'t be read'), { code: 'REQUESTS_DAMAGED' });
      return doc;
    },
    write: (id, doc) => replace(fileOf(id), JSON.stringify({ v: 1, ...doc }), { tmp: ownTmp(fileOf(id)) }),
    remove: (id) => fs.rmSync(fileOf(id), { force: true }),
    /** One program at a time orders with this number. */
    async hold(id, work) {
      makeFolder(root);
      const letGo = await holdFile(`${fileOf(id)}.lock`, { timeoutMs: WAIT_MS, staleMs: 2000 });
      if (!letGo) throw Object.assign(new Error('another program orders with this --request-id just now'), { code: 'HIRE_BUSY' });
      try { return await work(); } finally { letGo(); }
    },
  };
}

module.exports = { createRequests };
