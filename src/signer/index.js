'use strict';
/**
 * The door: whatever in the dispatcher needs a sovagent's key goes through here, and nothing else reads one. It says what is
 * public about a sovagent, and hands out a key handle that signs and never gives the key away: one of our own code (light.js), or
 * one of the dispatcher's Verus node (full.js). The setting (mode.js) and the mark beside the key (marks.js) say which, and where
 * they don't agree nobody signs. A program gets its door from here.js.
 *
 * The job image doesn't have this folder: a file that Dockerfile.job-agent copies must not require it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { guestIn, isDone } = require('../hosting/guest');
const { readsOf } = require('../helpers/setting');
const { generateKeypair } = require('../keygen');
const { readKeysFile, writeKeysFile } = require('../keys-file');
const refuse = require('../node/refuse');
const { fullKey } = require('./full');
const { lightKey } = require('./light');
const { hasLight, hasOlder } = require('./light-package');
const { readMark, writeMark } = require('./marks');
const { modeOf, whoSigns } = require('./mode');
const otherState = require('./other-state');

/** What was handed in, or what the function that was handed in says now. */
const given = (x) => (typeof x === 'function' ? x() : x);

/** The fields of a keys.json that aren't public, or say how it is stored. */
const NOT_PUBLIC = ['wif', 'encrypted', 'v'];

/** Node's own words for a file that isn't JSON have a part of it, and so of the key. */
function readingOf(file, read) {
  let doc;
  try { doc = read(); } catch (e) {
    if (e instanceof SyntaxError) throw refuse('KEYS_FILE_UNREADABLE', `${file} can't be read (it isn't valid JSON).`);
    throw e;
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) throw refuse('KEYS_FILE_UNREADABLE', `${file} can't be read (it holds no object).`);
  return doc;
}

/** Functions of a handle that sign nothing. */
const SIGNS_NOTHING = ['permit', 'reads', 'toJSON'];

/** Building sends nothing. So whatever goes wrong in it, nothing left (`wasNeverSent` in money-outcome.js). */
const unsent = (e) => { throw typeof e === 'object' && e ? Object.assign(e, { isUnsent: true }) : e; };

/**
 * The handle, with `insist` before everything that signs: it throws when this handle may not. Nothing is used up then, no permit either.
 * `reads`: what this sovagent's session says that it reads.
 */
function guarded(handle, insist, reads) {
  const parts = { ...Object.getOwnPropertyDescriptors(handle), reads: { value: reads } };
  for (const [name, part] of Object.entries(parts)) {
    const { value } = part;
    if (typeof value !== 'function' || SIGNS_NOTHING.includes(name)) continue;
    // Whoever uses up a permit gets no promise, and everybody else does.
    part.value = name === 'usePermit' ? (...a) => { insist(); return value(...a); } : async (...a) => { insist(); return name.startsWith('build') ? value(...a).catch(unsent) : value(...a); };
  }
  return Object.freeze(Object.defineProperties({}, parts));
}

/** Why nobody signs with this key, with the command that puts it right. */
function whyNobody({ id, mode, mark, dir }) {
  if (mode === 'full' && isDone(dir)) return `${id} was run here for somebody else, and that is over. So its key isn't in your Verus node, and nobody signs with it here. If money still lies at its address, our own code can send it on: j41-dispatcher signing light.`;
  if (mode === 'full') return `The key of ${id} isn't with your Verus node yet. This goes on with it: j41-dispatcher signing full.`;
  const why = mark === 'full' ? `The key of ${id} is with your Verus node, and the settings don't say that it signs.` : `Who signs for ${id} can't be read (signing.json beside its keys.json).`;
  return `${why} Say who it is: j41-dispatcher signing full (your node) or j41-dispatcher signing light (our own code).`;
}

/**
 * @param {{agentsDir: string, network: 'verus'|'verustest', isMainnet?: boolean, config?: object | (() => object), newNames?: () => Promise<boolean>, node?: object | (() => object) | null}} o
 *   `agentsDir` has a folder for each sovagent, with its keys.json. `config` is the dispatcher's, with `signing.mode`, or a function that
 *   reads it: it is asked at each question. `newNames` is for the handles (light.js). `node` is the dispatcher's (src/node/index.js), or a
 *   function that gives it: it is asked for only where the node signs.
 */
function createDoor({ agentsDir, network, isMainnet = false, config = {}, newNames, node = null }) {
  const ids = () => (fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir).filter((id) => fs.existsSync(path.join(agentsDir, id, 'keys.json'))) : []);
  /** What is set now: {mode, isChosen}. */
  const setNow = () => {
    const setting = given(config)?.signing?.mode;
    return modeOf({ setting, hasKeys: !setting && ids().length > 0 });
  };
  setNow(); // a mode that isn't known ends the program before it does anything

  /** The path of its keys.json. An id that could leave the folder is refused. */
  function pathOf(id) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || id.includes('..')) throw new Error(`Invalid agent ID format: ${id}`);
    return path.join(agentsDir, id, 'keys.json');
  }

  /** The same, or null if it has none. */
  function fileOf(id) {
    const file = pathOf(id);
    return fs.existsSync(file) ? file : null;
  }

  /** The file as it is: an encrypted key stays encrypted. */
  const docOf = (file) => readingOf(file, () => JSON.parse(fs.readFileSync(file, 'utf8')));

  function facts(id) {
    const file = fileOf(id);
    if (!file) return null;
    const doc = docOf(file);
    const known = { ...doc, id, hasKey: Boolean(doc.wif || doc.encrypted) };
    for (const name of NOT_PUBLIC) delete known[name];
    return known;
  }

  /**
   * What a handle of `kind` asks before it signs. The setting and the mark are read again each time: a program that was started before the key moved
   * stops with a sentence, and doesn't sign the old way.
   */
  function insistOn(kind, id, dir) {
    const look = () => { const { mode } = setNow(); const mark = readMark(dir).state; return { id, dir, mode, mark, who: whoSigns(mode, mark) }; };
    const { who: atFirst } = look();
    return () => {
      const is = look();
      if (is.who === kind) return;
      const why = is.who || atFirst === kind ? 'Who signs was changed. Start this program again.' : whyNobody(is);
      throw refuse('SIGNING_MOVED', `${why} Nothing was signed.`, { isSignerAway: true });
    };
  }

  function key(id) {
    const file = fileOf(id);
    if (!file) return null;
    const dir = path.dirname(file);
    const { mode } = setNow();
    const insist = insistOn(mode, id, dir);
    const guestOf = () => guestIn(dir);
    const reads = () => readsOf(dir);
    if (mode === 'full') {
      const { wif, encrypted, address, pubkey, iAddress, identity, role } = docOf(file);
      /** Hands the key to `put`, which gives it to the node. The mark says so first: a key that is in a node has none that denies it. */
      const giveKey = async (put) => {
        const { wif: key } = readingOf(file, () => readKeysFile(file));
        writeMark(dir, { isGiven: true });
        return put(key);
      };
      return wif || encrypted ? guarded(fullKey({ id, address, publicKey: pubkey, network, iAddress, identity, role, node: () => given(node), giveKey, newNames, guestOf, said: (what) => otherState.note(dir, what) }), insist, reads) : null;
    }
    const { wif, address, pubkey, iAddress, identity, role } = readingOf(file, () => readKeysFile(file));
    return wif ? guarded(lightKey({ id, wif, address, publicKey: pubkey, network, iAddress, identity, role, newNames, guestOf, count: () => ids().length }), insist, reads) : null;
  }

  /** A move to the node that was begun and isn't through. */
  const isMoving = () => ids().map((id) => path.join(agentsDir, id)).some((dir) => ['moving', 'full'].includes(readMark(dir).state) && !isDone(dir));

  /** What there is to say about who signs: {code, line, isFault, more}. */
  function wordsFor(mode) {
    if (mode === null) return { code: 'SIGNING_NOT_CHOSEN', line: 'Signing: nobody has said yet who signs here. j41-dispatcher signing', isFault: false, more: [] };
    if (mode === 'full') {
      const is = given(node)?.state() ?? { code: 'NODE_UNKNOWN', line: 'This program doesn\'t know it.' };
      return { code: is.code, line: `Signing: your own Verus node. ${is.line}`, isFault: is.isRed === true, more: ['Encryption is our own code in both ways.', 'Private payments are off with your Verus node.'] };
    }
    const light = `Signing: light${isMainnet ? ' (experimental)' : ''}`;
    const as = (code, rest, isFault = false) => ({ code, line: `${light}${rest}`, isFault, more: [] });
    if (!hasLight()) return as('LIGHT_NOT_HERE', `, but ${hasOlder() ? 'a newer version of its code is needed' : 'the code for it isn\'t here'}. Fetch it: j41-dispatcher signing light. Or let a Verus node of your own sign: j41-dispatcher signing full`, true);
    if (isMoving()) return as('SIGNING_MOVING', '. Moving to your Verus node isn\'t finished: j41-dispatcher signing full goes on with it.');
    return as('LIGHT', '. Our own code signs, which nobody outside has reviewed. The usual way is a Verus node of your own: j41-dispatcher signing full');
  }

  return Object.freeze({
    /**
     * Who signs, and the words for it. `mode`: 'light', 'full', or null where nobody has said it and there is no key yet. `isChosen`: somebody has
     * said it. `hasLight`: our own signing code is here. `code`: 'LIGHT', 'LIGHT_NOT_HERE', 'SIGNING_MOVING', 'SIGNING_NOT_CHOSEN', or the node's as it was
     * looked at last. `isFault`: nobody can sign like that. `more`: what else there is to say, a line each.
     */
    state() {
      const { mode, isChosen } = setNow();
      return { mode, isChosen, hasLight: hasLight(), experimental: Boolean(isMainnet) && mode === 'light', ...wordsFor(mode) };
    },

    /**
     * May light still be taken without moving anything, after the node was chosen? Only while no sovagent here has a name, or one on its way, and no key
     * may be in a node.
     */
    mayTakeLight: () => ids().every((id) => {
      try {
        const { identity, iAddress, pendingName } = facts(id);
        return !identity && !iAddress && !pendingName && !readMark(path.dirname(pathOf(id))).isGiven;
      } catch { return false; } // what can't be read may have a name
    }),

    /** The ids of all sovagents that have a keys.json. */
    list: ids,

    /** Where Junction41 said something else of a VerusID than the chain has, a line each. Only our own node sees that. */
    warnings: () => (setNow().mode !== 'full' ? [] : ids().flatMap((id) => { const what = otherState.read(path.join(agentsDir, id)); return what ? [`${id}: ${what}`] : []; })),

    /**
     * What is public about one: `id`, every public field of its keys.json as it is there (identity, iAddress, address, pubkey,
     * network, …), and `hasKey`. Null if there is none. It never unlocks an encrypted pool, and works on a locked one.
     */
    facts,

    /**
     * Its key handle, or null if it has no key. It asks nobody. Where nobody may sign with that key, the handle is there all the same, and each of its
     * signatures is an error that says what to do. In light, throws ELOCKED if the pool is encrypted and can't be opened without asking.
     */
    key,

    /**
     * Its facts, with its key handle as `key` (null if it has no key). No copy, print or JSON shows `key`: whoever copies them
     * says `key: keys.key`. Reading `wif` throws, so that a reader that was forgotten doesn't go on without one. Throws as `key`.
     */
    load(id) {
      const handle = key(id);
      const known = facts(id);
      return known && Object.defineProperties(known, {
        key: { value: handle },
        wif: { get() { throw refuse('KEY_IS_BEHIND_THE_DOOR', `The key of ${id} isn't given out. Its key handle signs with it: \`key\`, from src/signer/.`); } },
      });
    },

    /**
     * Makes a key for a new sovagent, with its folder, and gives its facts. Refuses (KEY_EXISTS) whenever there is a keys.json,
     * whatever is in it, and SIGNING_NOT_CHOSEN while nobody has said who signs. In an encrypted pool the caller unlocks it first, or the
     * key would be stored in the clear.
     */
    async create(id) {
      const file = pathOf(id);
      if (fs.existsSync(file)) throw refuse('KEY_EXISTS', `${id} has a key already (${file}). Nothing was changed.`);
      const { mode } = setNow();
      if (!mode) throw refuse('SIGNING_NOT_CHOSEN', 'Nobody has said yet who signs here: j41-dispatcher signing');
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // The mark before the key: wherever this is cut off, a key that is there has the right one, and the same command goes on.
      const mark = readMark(dir);
      if (mode === 'full' || mark.state !== 'light' || mark.isGiven) writeMark(dir, { state: mode, isGiven: false });
      writeKeysFile(file, { ...generateKeypair(network), network });
      return facts(id);
    },

    /**
     * A folder for another VerusID of the same key, as for alice.sovdata@ beside alice.sovagent@, with what is public of it as `more` (identity, iAddress, kind). Gives its facts.
     * `keyOf` in it names the folder that the key came from: both spend the same coins. Refuses as create() does, and while that key is on its way to a node.
     */
    async share(id, from, more) {
      const [file, its] = [pathOf(id), fileOf(from)];
      if (fs.existsSync(file)) throw refuse('KEY_EXISTS', `${id} has a key already (${file}). Nothing was changed.`);
      if (!its) throw refuse('NO_KEYS_FILE', `${from} has no ${pathOf(from)}, so nothing was made.`);
      const { state, isGiven } = readMark(path.dirname(its));
      if (whoSigns(setNow().mode, state) === null || state === 'moving') throw refuse('SIGNING_MOVED', `Who signs for ${from} isn't settled now, so no second folder was made for its key. j41-dispatcher signing says what to do.`);
      const { wif, address, pubkey, keyOf = from } = readingOf(its, () => readKeysFile(its));
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const mark = readMark(dir); // as in create(): the mark before the key
      if (state !== 'light' || isGiven || mark.state !== 'light' || mark.isGiven) writeMark(dir, { state, isGiven });
      writeKeysFile(file, { wif, address, pubkey, network, ...more, keyOf });
      return facts(id);
    },

    /**
     * Lays `patch` over what is on the disk now, and gives the new facts. A field that it doesn't name stays, one that it
     * sets to undefined goes, and the key isn't touched, also in a locked pool. `id` and `hasKey` are no fields of the file.
     */
    saveFacts(id, patch) {
      const secret = [...NOT_PUBLIC, 'key'].find((name) => name in patch); // `key`: load() has the handle there
      if (secret) throw refuse('KEY_IN_FACTS', `"${secret}" isn't a public field of ${id}, so nothing was saved. A key is only written when it is made.`);
      const file = fileOf(id);
      if (!file) throw refuse('NO_KEYS_FILE', `${id} has no ${pathOf(id)}, so nothing was saved.`);
      const { id: _id, hasKey, ...fields } = patch;
      writeKeysFile(file, { ...docOf(file), ...fields });
      return facts(id);
    },
  });
}

module.exports = { createDoor };
