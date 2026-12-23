'use strict';
/**
 * This side can't read a hire any more: its folder is gone, or nobody can open it. The other side is told so with a line that
 * this side's VerusID signs, once. Payment, completion, dispute and refund go on without the keys.
 *
 * The line can't be taken back, so nothing here says it on a guess: a locked keystore or a disk that doesn't answer isn't a loss.
 * It is written down before it is sent, in lost/<ref>.json: no secret in it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder } = require('../disk-files');
const { HireError, codeOf } = require('./errors');
const { isObject, REF, replaceSoon } = require('./folder');

/** `J41-KEYS-LOST|v:2|<jobRef>|Ts:<unix time>`, as Junction41 reads it (src/sealed-hire/steps.ts there). */
const buildKeysLost = (ref, ts) => `J41-KEYS-LOST|v:2|${ref}|Ts:${ts}`;
/** Junction41 takes a line that is at most 10 minutes old. */
const FRESH_MS = 8 * 60_000;

function createKeysLost({ folders, sign, junction41, now, log }) {
  const dir = path.join(folders.root, 'lost');
  const fileOf = (ref) => path.join(dir, `${ref}.json`);
  function read(ref) {
    const text = ifThere(() => fs.readFileSync(fileOf(ref), 'utf8'));
    if (text === null) return null;
    try {
      const doc = JSON.parse(text);
      return isObject(doc) && doc.v === 1 && doc.ref === ref ? doc : { v: 1, ref };
    } catch { return { v: 1, ref }; } // it was told, or was about to be
  }
  const save = (doc) => replaceSoon(fileOf(doc.ref), JSON.stringify(doc));

  /** Can this hire be opened here? Throws what isn't a loss. */
  function isThere(ref) {
    try { return folders.open(ref) !== null; } catch (e) {
      if (e.code === 'HIRE_FOLDER_DAMAGED') return false;
      throw e;
    }
  }

  return {
    /** What was signed for this hire and whether it was sent (`no`), or null. */
    read,
    refs: () => (ifThere(() => fs.readdirSync(dir)) ?? []).filter((n) => REF.test(n.slice(0, -5)) && n.endsWith('.json')).map((n) => n.slice(0, -5)),
    remove: (ref) => fs.rmSync(fileOf(ref), { force: true }),
    /** Tells the other side, once. The same call again sends what isn't there yet. */
    async lose({ ref, jobId }) {
      if (!read(ref) && isThere(ref)) throw new HireError('HIRE_KEYS_HERE');
      const letGo = await folders.hold(ref);
      try {
        makeFolder(dir);
        let doc = read(ref) ?? { v: 1, ref };
        if (Number.isSafeInteger(doc.no)) return { no: doc.no };
        for (let isAgain = false; ; isAgain = true) {
          if (!doc.text || !doc.signature || now() - doc.at > FRESH_MS || isAgain) {
            const text = buildKeysLost(ref, Math.floor(now() / 1000));
            doc = { v: 1, ref, jobId, at: now(), text, signature: await sign(text), no: null };
            await save(doc);
          }
          try {
            const { no } = await junction41().keysLost(jobId, doc);
            await save({ ...doc, no });
            log(`[Sealed hire] ${jobId} HIRE_KEYS_LOST_HERE: the other side was told.`);
            return { no };
          } catch (e) {
            if (codeOf(e) !== 'INVALID_TIMESTAMP' || isAgain) throw e;
          }
        }
      } finally { letGo(); }
    },
  };
}

module.exports = { createKeysLost, buildKeysLost };
