'use strict';
/**
 * The door: whatever in the dispatcher needs a sovagent's key goes through here, and nothing else reads one. It says what is
 * public about a sovagent, and hands out a key handle (light.js) that signs and never gives the key away.
 *
 * The job image doesn't have this folder: a file that Dockerfile.job-agent copies must not require it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { readKeysFile } = require('../keys-file');
const { lightKey } = require('./light');

const refuse = (code, message) => Object.assign(new Error(message), { code });

/** The fields of a keys.json that aren't public, or say how it is stored. */
const NOT_PUBLIC = ['wif', 'encrypted', 'v'];

/** Node's own words for a file that isn't JSON have a part of it, and so of the key. */
function readingOf(file, read) {
  try { return read(); } catch (e) {
    if (e instanceof SyntaxError) throw refuse('KEYS_FILE_UNREADABLE', `${file} can't be read (it isn't valid JSON).`);
    throw e;
  }
}

/**
 * @param {{agentsDir: string, network: 'verus'|'verustest', isMainnet?: boolean, config?: object}} o `agentsDir` has a folder
 *   for each sovagent, with its keys.json. `config` is the dispatcher's, with `signing.mode`.
 */
function createDoor({ agentsDir, network, isMainnet = false, config = {} }) {
  const mode = config?.signing?.mode || 'light';
  if (mode !== 'light') throw refuse('SIGNING_MODE', `signing.mode "${mode}" isn't known: this version signs with "light" only.`);

  /** The path of its keys.json, or null if it has none. An id that could leave the folder is refused. */
  function fileOf(id) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || id.includes('..')) throw new Error(`Invalid agent ID format: ${id}`);
    const file = path.join(agentsDir, id, 'keys.json');
    return fs.existsSync(file) ? file : null;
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
    facts(id) {
      const file = fileOf(id);
      if (!file) return null;
      const doc = readingOf(file, () => JSON.parse(fs.readFileSync(file, 'utf8')));
      const facts = { ...doc, id, hasKey: Boolean(doc.wif || doc.encrypted) };
      for (const name of NOT_PUBLIC) delete facts[name];
      return facts;
    },

    /** Its key handle, or null if it has no key. Throws ELOCKED if the pool is encrypted and can't be opened without asking. */
    key(id) {
      const file = fileOf(id);
      if (!file) return null;
      const { wif, iAddress, identity } = readingOf(file, () => readKeysFile(file));
      return wif ? lightKey({ id, wif, network, iAddress, identity }) : null;
    },
  });
}

module.exports = { createDoor };
