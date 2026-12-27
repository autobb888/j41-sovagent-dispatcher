'use strict';
/**
 * The door: whatever in the dispatcher needs a sovagent's key goes through here, and nothing else reads one. It says what is
 * public about a sovagent, and hands out a key handle (light.js) that signs and never gives the key away.
 *
 * The job image doesn't have this folder: a file that Dockerfile.job-agent copies must not require it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { guestIn } = require('../hosting/guest');
const { generateKeypair } = require('../keygen');
const { readKeysFile, writeKeysFile } = require('../keys-file');
const { lightKey } = require('./light');

const refuse = (code, message) => Object.assign(new Error(message), { code });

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

/**
 * @param {{agentsDir: string, network: 'verus'|'verustest', isMainnet?: boolean, config?: object, newNames?: () => Promise<boolean>}} o
 *   `agentsDir` has a folder for each sovagent, with its keys.json. `config` is the dispatcher's, with `signing.mode`. `newNames`
 *   is for the handles (light.js).
 */
function createDoor({ agentsDir, network, isMainnet = false, config = {}, newNames }) {
  const mode = config?.signing?.mode || 'light';
  if (mode !== 'light') throw refuse('SIGNING_MODE', `signing.mode "${mode}" isn't known: this version signs with "light" only.`);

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

  function key(id) {
    const file = fileOf(id);
    if (!file) return null;
    const { wif, iAddress, identity, role } = readingOf(file, () => readKeysFile(file));
    return wif ? lightKey({ id, wif, network, iAddress, identity, role, newNames, guestOf: () => guestIn(path.dirname(file)) }) : null;
  }

  return Object.freeze({
    /** Which mode signs, and the words for it. */
    state: () => ({
      mode,
      experimental: Boolean(isMainnet),
      line: `Signing: light${isMainnet ? ' (experimental: our own code, not yet reviewed by anybody outside)' : ''}`,
    }),

    /** The ids of all sovagents that have a keys.json. */
    list: () => (fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir).filter((id) => fs.existsSync(path.join(agentsDir, id, 'keys.json'))) : []),

    /**
     * What is public about one: `id`, every public field of its keys.json as it is there (identity, iAddress, address, pubkey,
     * network, …), and `hasKey`. Null if there is none. It never unlocks an encrypted pool, and works on a locked one.
     */
    facts,

    /** Its key handle, or null if it has no key. Throws ELOCKED if the pool is encrypted and can't be opened without asking. */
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
     * whatever is in it. In an encrypted pool the caller unlocks it first, or the key would be stored in the clear.
     */
    async create(id) {
      const file = pathOf(id);
      if (fs.existsSync(file)) throw refuse('KEY_EXISTS', `${id} has a key already (${file}). Nothing was changed.`);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeKeysFile(file, { ...generateKeypair(network), network });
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
