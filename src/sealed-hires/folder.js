'use strict';
/**
 * What a sealed hire has on the disk, the same for seller and buyer. In <agent>/sealed-hires/:
 *
 *   <ref>/hire-keys.json    all secrets, signed lines and sealed parts of the hire, encrypted under the keystore's master key.
 *                      Readable beside them: whose side it is, the job's number, since when, and which key it is encrypted with (`keyId`).
 *   <ref>/notes.json   what changes with each message; no secret (hire.js says what stands in it).
 *   <ref>/up, down     files on their way (files.js).
 *   <ref>.<what>.lock  one program at a time. Beside the folder, where `doctor` finds what a killed program leaves.
 *
 * <ref> is the hire's jobRef. A folder is built beside its place and then named, so it is there whole or not at all, and it
 * goes the same way: half a folder would look like lost keys, and those are told to the other side for good.
 *
 * Nothing is written without a key. The first hire that needs one has it made (keystore.hireKey), and never where something was locked before.
 * What can't be read because the keystore is locked, its key isn't here or is another one, or the disk doesn't answer, isn't lost: those are
 * errors of their own, and nobody is told anything because of them.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { cleanUp, flushFolder, ifThere, makeFolder, ownTmp, replace, write } = require('../disk-files');
const { holdFile } = require('../file-lock');
const { HireError } = require('./errors');

const FOLDER = 'sealed-hires';
const REF = /^[0-9a-f]{64}$/;
const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ROLES = ['buyer', 'seller'];
const LOCKS = ['receive', 'send', 'up', 'down', 'step', 'notes'];
/** A change of the notes takes milliseconds, on a busy disk a second. */
const NOTES_WAIT_MS = 30_000;
/** Half-made and half-removed folders of a program that was killed. */
const LEFT_BEHIND_MS = 3600 * 1000;
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Notes that nothing stands in yet. `oldUntil`: up to this place everything may have been handled before; null: not known yet. */
const newNotes = (oldUntil) => ({ v: 1, oldUntil, frames: null, place: 0, said: {}, held: [], unsure: [], checks: [], allowed: [], look: [], troubles: {}, events: [], closed: null, lostThere: false, endedAt: null });
const isNotes = (n) => isObject(n) && n.v === 1 && Number.isSafeInteger(n.place) && isObject(n.said) && isObject(n.troubles) && [n.held, n.allowed, n.look, n.events].every(Array.isArray);

/** As `replace`, but without holding up the program while the disk works. For what changes with every message. */
async function replaceSoon(file, text) {
  const next = ownTmp(file);
  try {
    const f = await fsp.open(next, 'w', 0o600);
    try {
      await f.writeFile(text);
      await f.sync();
    } finally { await f.close(); }
    await fsp.rename(next, file);
  } catch (e) {
    cleanUp(() => fs.rmSync(next, { force: true }));
    throw e;
  }
  flushFolder(path.dirname(file));
}

/** What a hire says about the key that it is encrypted with. Those of 2.42.0 say nothing. */
const keyIdOf = (key) => crypto.createHash('sha256').update('J41-HIRE-KEY|').update(key).digest('hex').slice(0, 16);

/** As long as a no counts: that look reads a file of every sealed hire here. */
const LOOK_AGAIN_MS = 60_000;
let fit = { of: null, is: false, until: 0 };

/**
 * Were all sealed hires here made with this key? If not, a file was put back that belongs to another folder. A new hire would need that one,
 * and whoever then puts the right one in its place could never read it again.
 */
function allFit(agentsDir, keyId) {
  const of = `${keyId} ${agentsDir}`;
  if (fit.of === of && (fit.is || Date.now() < fit.until)) return fit.is;
  const orElse = (work, other) => { try { return work(); } catch { return other; } }; // whoever opens it says what is wrong with it
  const is = orElse(() => sealedHireDirs(agentsDir), [])
    .every((dir) => orElse(() => [undefined, keyId].includes(JSON.parse(fs.readFileSync(path.join(dir, 'hire-keys.json'), 'utf8')).keyId), true));
  fit = { of, is, until: Date.now() + LOOK_AGAIN_MS };
  return is;
}

/** @param {{agentDir: string, keystore: object, now?: () => number, log?: (line: string) => void}} o */
function createFolders({ agentDir, keystore, now = Date.now, log = (line) => console.log(line) }) {
  const root = path.join(agentDir, FOLDER);
  const placeOf = (ref) => {
    if (!REF.test(String(ref))) throw new HireError('HIRE_VALUE', { field: 'ref' });
    return path.join(root, ref);
  };

  /** `isNew`: for a hire that isn't here yet, so its key may be made now. */
  function masterKey({ isNew = false } = {}) {
    const agentsDir = path.dirname(agentDir);
    let key;
    try {
      key = keystore.hireKey(isNew ? {
        mayMake: () => !require('../keys-migrate').hasLocked(agentsDir, { isSure: true }),
        onMade: (file) => log(`[Sealed hire] Made the key for your sealed hires: ${file}. It belongs into every copy of this folder.`),
      } : {});
    } catch (e) {
      if (!/^KEYSTORE_/.test(e.code)) throw e;
      throw new HireError(e.code, { why: e.why });
    }
    if (isNew && !allFit(agentsDir, keyIdOf(key))) throw new HireError('KEYSTORE_KEY_GONE');
    return key;
  }
  /** The key of a hire that is here. With another one it is no damage. */
  function keyOf(doc) {
    const key = masterKey();
    if (doc.keyId !== undefined && doc.keyId !== keyIdOf(key)) throw new HireError('KEYSTORE_KEY_GONE');
    return key;
  }
  const encrypted = (value, key) => keystore.encryptSecret(key, Buffer.from(JSON.stringify(value), 'utf8'));
  const decrypted = (envelope, key) => JSON.parse(keystore.decryptSecret(key, envelope).toString('utf8'));

  const keysText = ({ ref, role, jobId = null, at }, facts, key) => JSON.stringify({ v: 1, ref, role, jobId, at, keyId: keyIdOf(key), encrypted: encrypted({ ref, role, facts }, key) });

  /** What stands readable in hire-keys.json, or null where there is no such hire. */
  function outside(ref) {
    const dir = placeOf(ref);
    const text = ifThere(() => fs.readFileSync(path.join(dir, 'hire-keys.json'), 'utf8'));
    if (text === null) {
      if (ifThere(() => fs.statSync(dir)) === null) return null;
      throw new HireError('HIRE_FOLDER_DAMAGED');
    }
    let doc = null;
    try { doc = JSON.parse(text); } catch { /* below */ }
    const isGood = isObject(doc) && doc.v === 1 && doc.ref === ref && ROLES.includes(doc.role) && (doc.jobId === null || JOB_ID.test(doc.jobId)) && isObject(doc.encrypted);
    if (!isGood) throw new HireError('HIRE_FOLDER_DAMAGED');
    return doc;
  }

  function openFacts(doc) {
    const key = keyOf(doc); // a locked keystore is no damage
    let inside = null;
    try { inside = decrypted(doc.encrypted, key); } catch { /* below */ }
    if (inside?.ref !== doc.ref || inside.role !== doc.role || !isObject(inside.facts)) throw new HireError('HIRE_FOLDER_DAMAGED');
    return inside.facts;
  }

  /** One hire's folder. */
  function folderOf(ref) {
    const dir = placeOf(ref);
    const keysFile = path.join(dir, 'hire-keys.json');
    const notesFile = path.join(dir, 'notes.json');
    let known = { is: '', doc: null, facts: null };

    /** Another program may have changed the file: a new one has another number. */
    function look() {
      const s = ifThere(() => fs.statSync(keysFile, { bigint: true }));
      const is = s && `${s.ino} ${s.mtimeNs} ${s.size}`;
      if (!is || is !== known.is) {
        const doc = outside(ref);
        if (!doc) throw new HireError('HIRE_FOLDER_NONE');
        known = { is, doc, facts: null };
      }
      return known;
    }

    /** Gives back what lets it go. Throws HIRE_BUSY when another piece of work has it for so long, here or in another program. */
    async function hold(what, { waitMs = NOTES_WAIT_MS } = {}) {
      const timeoutMs = Math.max(waitMs, 20);
      const letGo = await holdFile(path.join(root, `${ref}.${what}.lock`), { timeoutMs, staleMs: Math.min(2000, timeoutMs / 2) });
      if (!letGo) throw new HireError('HIRE_BUSY');
      return letGo;
    }

    async function readNotes() {
      let text = null;
      try { text = await fsp.readFile(notesFile, 'utf8'); } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        look(); // without its folder there is nothing to note either
        return { text, notes: newNotes(null) };
      }
      let notes = null;
      try { notes = JSON.parse(text); } catch { /* below */ }
      if (!isNotes(notes)) throw new HireError('HIRE_NOTES_DAMAGED');
      return { text, notes };
    }

    return {
      ref,
      dir,
      hold,
      get role() { return look().doc.role; },
      get jobId() { return look().doc.jobId; },
      get at() { return look().doc.at; },
      /** What only this side knows of the hire. The object is a copy. */
      facts() {
        const here = look();
        here.facts ??= JSON.stringify(openFacts(here.doc));
        return JSON.parse(here.facts);
      },
      /** `work(facts, doc)` changes them; on the disk before this resolves. */
      async change(work) {
        const letGo = await hold('notes');
        try {
          const { doc } = look();
          const facts = openFacts(doc); // with the key that is here now: it is written with that one
          const next = { ...doc };
          const result = work(facts, next);
          replace(keysFile, keysText(next, facts, keyOf(doc)), { tmp: ownTmp(keysFile) });
          return result;
        } finally { letGo(); }
      },
      /**
       * One change of the notes, among all programs that work on this hire: `work(notes)` changes them and may wait for its
       * own calculations, never for the network. What it changed is on the disk before this resolves, or throws: a refusal of
       * HireFrames has something to note too.
       */
      async batch(work) {
        const letGo = await hold('notes');
        try {
          const { text, notes } = await readNotes();
          let failed = null;
          let result;
          try { result = await work(notes); } catch (e) { failed = { e }; }
          const next = JSON.stringify(notes);
          if (next !== text) await replaceSoon(notesFile, next);
          if (failed) throw failed.e;
          return result;
        } finally { letGo(); }
      },
      /** The notes as they are, to look at. */
      notes: async () => (await readNotes()).notes,
      encrypted: (value) => encrypted(value, keyOf(look().doc)),
      decrypted: (envelope) => decrypted(envelope, keyOf(look().doc)),
    };
  }

  return {
    root,
    /** Null, or why no sealed hire can be kept here. `isNew`: asked for one that is about to be made, as in masterKey. */
    trouble(o) {
      try { masterKey(o); return null; } catch (e) {
        if (e instanceof HireError) return e;
        throw e;
      }
    },
    /** All hires that have a folder here, in no order. */
    refs: () => (ifThere(() => fs.readdirSync(root)) || []).filter((name) => REF.test(name)),
    outside,
    /** A new hire: on the disk wholly when this returns. */
    make({ ref, role, jobId = null }, facts) {
      const dir = placeOf(ref);
      if (!ROLES.includes(role)) throw new HireError('HIRE_VALUE', { field: 'role' });
      if (jobId !== null && !JOB_ID.test(jobId)) throw new HireError('HIRE_VALUE', { field: 'jobId' });
      const text = keysText({ ref, role, jobId, at: now() }, facts, masterKey({ isNew: true }));
      makeFolder(root);
      const next = path.join(root, `.new-${ref}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      try {
        fs.mkdirSync(next, { mode: 0o700 });
        write(path.join(next, 'hire-keys.json'), text, 'wx');
        write(path.join(next, 'notes.json'), JSON.stringify(newNotes(0)), 'wx');
        flushFolder(next);
        fs.renameSync(next, dir); // refused where there is a folder with something in it
      } catch (e) {
        cleanUp(() => fs.rmSync(next, { recursive: true, force: true }));
        throw e.code === 'ENOTEMPTY' || e.code === 'EEXIST' ? new HireError('HIRE_FOLDER_EXISTS') : e;
      }
      flushFolder(root);
      return folderOf(ref);
    },
    /** Null where there is none. Throws HIRE_FOLDER_DAMAGED when nobody can open it any more. */
    open(ref) {
      const doc = outside(ref);
      if (!doc) return null;
      openFacts(doc);
      return folderOf(ref);
    },
    /** One that is there; nothing of it is opened. */
    at: folderOf,
    /** Keeps other programs off this hire's notes, also where it has no folder. */
    hold: (ref) => folderOf(ref).hold('notes'),
    /** Takes a hire's folder away with all that lies in it. False when another program works on it: next time then. */
    async remove(ref) {
      const dir = placeOf(ref);
      const folder = folderOf(ref);
      const held = [];
      try {
        for (const what of LOCKS) held.push(await folder.hold(what, { waitMs: 100 }));
        const gone = path.join(root, `.gone-${ref}-${crypto.randomBytes(4).toString('hex')}`);
        if (ifThere(() => { fs.renameSync(dir, gone); return true; }) === null) return true;
        flushFolder(root);
        fs.rmSync(gone, { recursive: true, force: true });
        return true;
      } catch (e) {
        if (e.code === 'HIRE_BUSY') return false;
        throw e;
      } finally { for (const letGo of held) letGo(); }
    },
    /** What killed programs left: half a folder, half a file. */
    sweep() {
      const below = (dir) => (ifThere(() => fs.readdirSync(dir)) || []).map((name) => path.join(dir, name));
      const halves = [...below(root).filter((at) => /^\.(new|gone)-/.test(path.basename(at))),
        ...below(root).filter((at) => REF.test(path.basename(at))).flatMap(below).filter((at) => at.endsWith('.tmp'))];
      for (const at of halves) {
        const s = ifThere(() => fs.statSync(at));
        if (s && now() - s.mtimeMs > LEFT_BEHIND_MS) fs.rmSync(at, { recursive: true, force: true });
      }
    },
  };
}

/** The folders of all sealed hires here, for all sovagents. They can't be read without their key. */
function sealedHireDirs(agentsDir) {
  return (ifThere(() => fs.readdirSync(agentsDir)) || []).flatMap((id) => {
    const root = path.join(agentsDir, id, FOLDER);
    return (ifThere(() => fs.readdirSync(root)) || []).filter((name) => REF.test(name)).map((name) => path.join(root, name));
  });
}
const countSealedHires = (agentsDir) => sealedHireDirs(agentsDir).length;

module.exports = { createFolders, countSealedHires, sealedHireDirs, keyIdOf, allFit, replaceSoon, REF, JOB_ID, isObject };
