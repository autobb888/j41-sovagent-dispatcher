'use strict';
// Item 18 (Task 5b): a buyer's payments the platform has not recorded yet, kept per buyer until it
// does (unrecorded-payments.json, beside wallet-pending.json).
//
// wallet-pending.json cannot hold this: it is one stamp, unlinked as soon as the transaction
// confirms and overwritten by the buyer's next spend. Either would make `pay` for the unrecorded
// job pay it a second time. An entry here is written when the money may have left and removed
// only when the platform has recorded it, so `pay` resubmits the same txid instead.

const fs = require('fs');
const path = require('path');

const FILENAME = 'unrecorded-payments.json';

function unrecordedStore(dir) {
  const file = path.join(dir, FILENAME);

  /** { [jobId]: { txid|null, at, amount, kind, ambiguous? } }. Throws when the file is unreadable. */
  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return {};
      throw e;
    }
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${FILENAME} is not an object`);
    return v;
  }

  function save(map) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** Read-modify-write. An unreadable file is moved aside (never silently overwritten). */
  function update(fn) {
    let map;
    try {
      map = load();
    } catch {
      try { fs.renameSync(file, `${file}.unreadable-${Date.now()}`); } catch { /* gone */ }
      map = {};
    }
    fn(map);
    save(map);
  }

  return {
    file,
    load,
    get: (jobId) => load()[jobId] || null,
    put: (jobId, entry) => update((m) => { m[jobId] = entry; }),
    drop: (jobId) => update((m) => { delete m[jobId]; }),
  };
}

module.exports = { unrecordedStore, FILENAME };
