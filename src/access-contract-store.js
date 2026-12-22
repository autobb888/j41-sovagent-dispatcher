'use strict';
/**
 * Stage 1C Task 6: per-contract state (R16, I5), one file per contract in `<dir>/contracts/<nonce>.json` (0600,
 * written atomically):
 * - the contract's facts (role, buyer, listing, mode, currency, state, …);
 * - its keys, encrypted under the keystore's master key when the keystore is unlocked (as keys.json is);
 * - the replay windows, keyed by channel (the frame channel is the contract nonce; stage 3 adds sub-channels);
 * - the reserved sequence ceilings, per channel and direction: a ceiling is written before any frame of the block it
 *   covers is sent or accepted, so a restart resumes above it;
 * - the ledger totals and counters.
 * Updates are kept in memory and flushed every 10 s and at stop; creation, keys, ceilings and a data query about to be
 * sent (save) are written at once.
 * Owner round: a buyer's evidence (its kept receipts and any contradiction found among them) is kept beside the
 * record in `<nonce>.evidence.json` (0600): never copied into a record view, flushed with the records, dropped at end.
 */

const fs = require('fs');
const path = require('path');
const { makeFolder, replace } = require('./disk-files');

const HEX64 = /^[0-9a-f]{64}$/;
const BLOCK = 1024;
const FLUSH_MS = 10_000;

function createContractStore(dir, {
  keystore, blockSize = BLOCK, flushMs = FLUSH_MS, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}) {
  const folder = path.join(dir, 'contracts');
  const records = new Map();
  const dirty = new Set();
  const evidenceOf = new Map();
  const dirtyEvidence = new Set();
  let timer = null;
  const evidenceFile = (nonce) => path.join(folder, `${nonce}.evidence.json`);

  if (fs.existsSync(folder)) {
    const found = new Map();
    for (const name of fs.readdirSync(folder)) {
      const m = /^([0-9a-f]{64})\.json$/.exec(name);
      if (m) records.set(m[1], JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
      const e = /^([0-9a-f]{64})\.evidence\.json$/.exec(name);
      if (e) found.set(e[1], JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
    }
    for (const [nonce, ev] of found) if (records.has(nonce)) evidenceOf.set(nonce, ev);
    // A record written before the owner round kept its receipts in the ledger: they move to the evidence file.
    for (const [nonce, r] of records) {
      if (!r.ledger || !Array.isArray(r.ledger.receipts)) continue;
      if (!evidenceOf.has(nonce)) evidenceOf.set(nonce, { packs: r.ledger.receipts, found: null });
      delete r.ledger.receipts;
      dirty.add(nonce);
      dirtyEvidence.add(nonce);
    }
  }

  function writeAt(file, value) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }
  function writeFile(nonce, record) {
    writeAt(path.join(folder, `${nonce}.json`), record);
  }
  function writeEvidence(nonce) {
    if (evidenceOf.has(nonce)) writeAt(evidenceFile(nonce), evidenceOf.get(nonce));
    dirtyEvidence.delete(nonce);
  }

  function write(nonce) {
    writeFile(nonce, records.get(nonce));
    dirty.delete(nonce);
  }

  function encodeKey(bytes) {
    const buf = Buffer.from(bytes);
    return keystore.isUnlocked() ? { encrypted: keystore.encryptSecret(keystore.getMasterKey(), buf) } : { hex: buf.toString('hex') };
  }

  function must(nonce) {
    const r = records.get(nonce);
    if (!r) {
      const e = new Error(`No contract ${String(nonce).slice(0, 12)}… in the store`);
      e.code = 'CONTRACT_UNKNOWN';
      throw e;
    }
    return r;
  }

  function publicView(r) {
    const { keys, ...rest } = r;
    return JSON.parse(JSON.stringify(rest));
  }

  return {
    dir,
    /** A new contract with its keys, in one write (review 3): on disk before it exists in memory, or not at all. */
    create(nonce, facts, keys = {}) {
      if (!HEX64.test(String(nonce))) throw new Error('A contract nonce is 64 lowercase hex');
      if (records.has(nonce)) {
        const e = new Error('The contract is already in the store');
        e.code = 'CONTRACT_EXISTS';
        throw e;
      }
      const encoded = {};
      for (const [name, bytes] of Object.entries(keys)) encoded[name] = encodeKey(bytes);
      const record = { ...facts, nonce, keys: encoded, windows: {}, ceilings: {}, ledger: {}, counters: {} };
      writeFile(nonce, record);
      records.set(nonce, record);
    },
    has(nonce) {
      return records.has(nonce);
    },
    get(nonce) {
      const r = records.get(nonce);
      return r ? publicView(r) : null;
    },
    list() {
      return [...records.values()].map(publicView);
    },
    update(nonce, fn) {
      fn(must(nonce));
      dirty.add(nonce);
    },
    setKey(nonce, name, bytes) {
      must(nonce).keys[name] = encodeKey(bytes);
      write(nonce);
    },
    /** Task 9: one key spent once its successor exists (the buyer's K_grant and seal seed, after K_contract). */
    dropKey(nonce, name) {
      const r = must(nonce);
      if (!Object.prototype.hasOwnProperty.call(r.keys, name)) return;
      delete r.keys[name];
      write(nonce);
    },
    /** Review 8: a settled or dead contract's keys are erased from memory and disk. */
    eraseKeys(nonce) {
      const r = must(nonce);
      if (Object.keys(r.keys).length === 0) return;
      r.keys = {};
      write(nonce);
    },
    key(nonce, name) {
      const k = must(nonce).keys[name];
      if (!k) return null;
      if (k.encrypted !== undefined) {
        if (!keystore.isUnlocked()) {
          const e = new Error('The contract keys are encrypted and the keystore is locked');
          e.code = 'ELOCKED';
          throw e;
        }
        return Buffer.from(keystore.decryptSecret(keystore.getMasterKey(), k.encrypted));
      }
      return Buffer.from(k.hex, 'hex');
    },
    /** The ceiling covering sequence `seq` on (channel, dir); a new block's ceiling is on disk before this returns. */
    reserve(nonce, channel, dirName, seq) {
      const r = must(nonce);
      const c = (r.ceilings[channel] = r.ceilings[channel] || {});
      const current = Number.isInteger(c[dirName]) ? c[dirName] : 0;
      if (seq < current) return current;
      c[dirName] = (Math.floor(seq / blockSize) + 1) * blockSize;
      write(nonce);
      return c[dirName];
    },
    /** Owner round: the buyer's kept receipts and the contradiction found among them (copies of the lists). */
    evidence(nonce) {
      must(nonce);
      const ev = evidenceOf.get(nonce);
      return ev ? { packs: [...ev.packs], found: ev.found || null } : { packs: [], found: null };
    },
    updateEvidence(nonce, fn) {
      must(nonce);
      const ev = evidenceOf.get(nonce) || { packs: [], found: null };
      fn(ev);
      evidenceOf.set(nonce, ev);
      dirtyEvidence.add(nonce);
    },
    /** At the end of a contract: no dispute can be opened any more (Junction41 disputes only a paused contract). */
    dropEvidence(nonce) {
      evidenceOf.delete(nonce);
      dirtyEvidence.delete(nonce);
      try { fs.unlinkSync(evidenceFile(nonce)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    },
    /** 2B fix wave 2 (N3): one record written now, for a change that must be on disk before what follows it. */
    save(nonce) {
      must(nonce);
      write(nonce);
    },
    /** Right before money moves: the record is on the disk itself, so that no power cut makes the next run pay again. */
    saveOnDisk(nonce) {
      must(nonce);
      makeFolder(folder);
      replace(path.join(folder, `${nonce}.json`), JSON.stringify(records.get(nonce)));
      dirty.delete(nonce);
    },
    flush() {
      for (const nonce of [...dirty]) write(nonce);
      for (const nonce of [...dirtyEvidence]) writeEvidence(nonce);
    },
    start() {
      if (timer) return;
      timer = setIntervalFn(() => this.flush(), flushMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      if (timer) clearIntervalFn(timer);
      timer = null;
      this.flush();
    },
  };
}

/** The records on disk, read only (fix batch W3: `refunds` in its own process). Throws when one cannot be read. */
function readContractRecords(dir) {
  const folder = path.join(dir, 'contracts');
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter((name) => /^[0-9a-f]{64}\.json$/.test(name))
    .map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
}

module.exports = { createContractStore, readContractRecords };
