'use strict';
/**
 * Every hire of a sovagent's work is sealed. Here is what is left of the ones that Junction41 can read: when it stopped to take them, and whether an
 * order came before that. Those that were begun go on to their end, and one that it let through before is still taken. After that none is, whoever
 * passes it on. This is about work alone: for what else is sold, Junction41 may have begun with sealed
 * orders later, and the mark on the seller's VerusID says it (cli.js).
 *
 * Junction41 says at GET /v1/version that every hire is sealed (`hires.sealedOnly`), and not since when. So the moment when this computer first
 * heard it is written down, and it counts for good: nothing that Junction41 says later opens it again.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files');
const { readOrder } = require('./signed-order');

const FILE = 'readable-hires.json';
const ASK_AGAIN_MS = 5 * 60_000;

/** When its buyer signed it, in ms: out of the signed order where there is one, else as Junction41 says. NaN: nobody says it. */
function orderedAt(job) {
  const order = typeof job?.hire?.text === 'string' ? readOrder(job.hire.text) : null;
  const signedAt = order?.ts ?? order?.timestamp;
  return Number.isFinite(signedAt) ? signedAt * 1000 : Date.parse(job?.timestamps?.created ?? job?.createdAt ?? '');
}

/** @param {{dir: string, now?: () => number}} o - `dir`: the dispatcher's own folder */
function createReadableHires({ dir, now = Date.now }) {
  const file = path.join(dir, FILE);
  let askedAt = null;
  let end = null;

  function noted() {
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    if (text === null) return null;
    try { return Date.parse(JSON.parse(text).endedAt) || 0; } catch { return 0; } // it was heard once, and nobody knows when
  }

  return {
    /**
     * Since when none is taken, in ms, or null while Junction41 still takes them. One that can't be asked has said nothing new.
     * @param {() => Promise<object>} version - GET /v1/version
     */
    async endedAt(version) {
      end ??= noted();
      if (end !== null || (askedAt !== null && now() - askedAt < ASK_AGAIN_MS)) return end;
      let is;
      try { is = await version(); } catch { return null; }
      askedAt = now();
      if (is?.hires?.sealedOnly !== true) return null;
      end = askedAt;
      makeFolder(dir);
      replace(file, JSON.stringify({ v: 1, endedAt: new Date(end).toISOString() }), { tmp: ownTmp(file) });
      return end;
    },
    /** Did this order come when none was taken any more? */
    async isTooLate(job, version) {
      const at = await this.endedAt(version);
      return at !== null && !(orderedAt(job) <= at);
    },
  };
}

module.exports = { createReadableHires, orderedAt };
