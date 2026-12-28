'use strict';
/**
 * Registers a listing's identity through Junction41, for `setup`, `register` and the menu.
 *
 * Junction41 finishes a registration also when nobody waits for it any more (Ctrl+C, a closed terminal). So the name is noted
 * in keys.json before the request goes out, and a name that is taken is looked up: it may be this listing's own.
 */
const { keysAnswerNames } = require('./hire.js');
const { nodeFor } = require('./signer/commands');

/**
 * Whether `preview` (its full name) belongs to the key of `address` and to nobody else: 'own' with its i-address, 'other', or
 * 'unknown' when it couldn't be read. The name alone never decides.
 */
async function whoseIdentity(client, preview, address) {
  let found;
  try { found = await client.getIdentityKeys(preview); } catch (e) {
    return { whose: e.statusCode === 404 || e.statusCode === 410 ? 'other' : 'unknown', why: e.message };
  }
  const only = Array.isArray(found?.primaryAddresses) && found.primaryAddresses.length === 1 ? found.primaryAddresses[0] : null;
  const isOwn = !!address && only === address && found.minimumSignatures === 1
    && /^i[A-Za-z0-9]{33}$/.test(found.iaddress || '') && keysAnswerNames(found, preview);
  return isOwn ? { whose: 'own', iAddress: found.iaddress } : { whose: 'other' };
}

/**
 * @param {object} o
 * @param {object} o.agent     a session with the listing's key and no identity (sessionOf)
 * @param {string} o.name      the name as typed; `preview` is the full one
 * @param {string} o.address   the R-address of the listing's own key
 * @param {boolean} [o.takesLight]   the command that was called has `--light`
 * @param {(patch: object) => void} o.save   writes facts to keys.json; undefined takes a field away
 * @returns {Promise<{identity, iAddress, kind, isTakenOver: boolean}>} throws what the registration throws, with what to do
 */
async function registerIdentity({ agent, name, preview, kind, network, address, save, takesLight = false }) {
  const done = (identity, iAddress, itsKind, isTakenOver) => {
    save({ identity, iAddress, kind: itsKind, pendingName: undefined, registrationStatus: undefined, registrationTimestamp: undefined, onboardId: undefined, lastOnboardStatus: undefined });
    return { identity, iAddress, kind: itsKind, isTakenOver };
  };
  await nodeFor('texts', { takesLight }); // before the name is noted: from then on the way of signing is settled for good
  save({ pendingName: name, kind });
  let result;
  try {
    result = await agent.register(name, network, { kind });
  } catch (e) {
    if (e.code === 'NAME_IN_PROGRESS') {
      e.message = `${preview} is being registered right now. If that is your own registration from before, run the same command again in a few minutes. If it isn't, choose another name.`;
    }
    if (e.code !== 'NAME_TAKEN') throw e;
    const { whose, iAddress, why } = await whoseIdentity(agent.client, preview, address);
    if (whose === 'own') return done(preview, iAddress, kind, true);
    if (whose === 'unknown') {
      e.message += `. Whether it is yours couldn't be read (${why}): run the same command again in a few minutes.`;
    } else {
      save({ pendingName: undefined }); // it holds no name that belongs to somebody else
      e.message += `, and it doesn't belong to this listing's key. Choose another name.`;
    }
    throw e;
  }
  return done(result.identity, result.iAddress, result.kind || kind, false);
}

module.exports = { registerIdentity, whoseIdentity };
