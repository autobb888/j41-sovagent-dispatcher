'use strict';
/**
 * Registers a listing's identity through Junction41, for `setup`, `register`, `buyer add` and the menu.
 *
 * Junction41 finishes a registration also when nobody waits for it any more (Ctrl+C, a closed terminal). So the name is noted in keys.json before the
 * request goes out, and the number of the registration as soon as there is one: by that number the same command, and `recover`, find what became of it,
 * below whichever parent the name stands. Without a number each whole name is looked at that it can have, and the key decides whose it is.
 */
const { kindOfParent } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { assertNotProtocolMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { keysAnswerNames } = require('./hire.js');
const { identitiesEqual, leafFromIdentity } = require('./listing-kind');
const { maybeNames } = require('./new-name');
const { nodeFor } = require('./signer/commands');
const { untrusted } = require('./untrusted');

/** A registration takes one or two blocks. It is asked about every ten seconds, for 25 minutes at most. */
const AGAIN_MS = 10_000;
const TIMES = 150;
/** What a registration leaves in keys.json, all taken away again. */
const NOTHING_OPEN = Object.freeze({ pendingName: undefined, registeringAs: undefined, registrationStatus: undefined, registrationTimestamp: undefined, onboardId: undefined, lastOnboardStatus: undefined });
/** What it keeps where the name wasn't there in time: the number, and the whole name as Junction41 says it. */
const timedOut = (e) => ({
  registrationStatus: 'timeout', ...(e.identityName?.includes('.') && { identity: e.identityName, pendingName: undefined }), ...(e.onboardId && { onboardId: e.onboardId }), ...(e.lastStatus && { lastOnboardStatus: e.lastStatus }),
});

/**
 * Whether `preview` (its full name) belongs to the key of `address` and to nobody else: 'own' with its i-address, 'other', or
 * 'unknown' when it couldn't be read. The name alone never decides. `isFree`: nobody has it.
 */
async function whoseIdentity(client, preview, address) {
  let found;
  try { found = await client.getIdentityKeys(preview); } catch (e) {
    const isFree = e.statusCode === 404 || e.statusCode === 410;
    return { whose: isFree ? 'other' : 'unknown', why: e.message, isFree };
  }
  const only = Array.isArray(found?.primaryAddresses) && found.primaryAddresses.length === 1 ? found.primaryAddresses[0] : null;
  const isOwn = !!address && only === address && found.minimumSignatures === 1
    && /^i[A-Za-z0-9]{33}$/.test(found.iaddress || '') && keysAnswerNames(found, preview);
  return isOwn ? { whose: 'own', iAddress: found.iaddress } : { whose: 'other', isFree: false };
}

/** Which of these whole names is one's own: { is: 'own', identity, iAddress }, 'none', or 'unknown' with why. */
async function ownOf(client, names, address) {
  let no = { is: 'none' };
  for (const name of names) {
    const { whose, iAddress, why } = await whoseIdentity(client, name, address);
    if (whose === 'own') return { is: 'own', identity: name, iAddress };
    if (whose === 'unknown') no = { is: 'unknown', why };
  }
  return no;
}

const isThere = (is) => is.status === 'registered' && Boolean(is.identity) && Boolean(is.iAddress) && is.iAddress !== 'pending-lookup';
/** The first part of the name that an earlier run was about, or ''. `facts`: keys.json. */
const nameBefore = (facts) => leafFromIdentity(facts.registeringAs ?? (facts.iAddress ? null : facts.identity) ?? facts.pendingName ?? '');

/**
 * What became of a registration that an earlier run began: { is: 'own', identity, iAddress }, 'open' (it goes on, with `status` and `says`), 'failed' with
 * why, 'none', or 'unknown' with why.
 */
async function lookAgain({ client, facts, address }) {
  const said = facts.registeringAs ?? facts.identity;
  if (facts.onboardId) {
    try {
      const is = await client.onboardStatus(facts.onboardId);
      // The number is about the name that is noted, or it says nothing about it.
      if (!is.identity || leafFromIdentity(is.identity).toLowerCase() === nameBefore(facts).toLowerCase()) {
        if (isThere(is)) return { is: 'own', identity: is.identity, iAddress: is.iAddress };
        if (is.status === 'failed') return { is: 'failed', why: is.error };
        // What Junction41 notes of it can be behind the chain.
        const there = await ownOf(client, [is.identity ?? said].filter(Boolean), address);
        return there.is === 'own' ? there : { is: 'open', status: is.status, says: is.waits ? is.message : null };
      }
    } catch (e) {
      if (e.statusCode !== 404) return { is: 'unknown', why: e.message };
    }
  }
  return ownOf(client, said ? [said] : maybeNames(facts.pendingName, facts.kind), address);
}

/** Waits until the name is there. Junction41 being away for a moment ends no waiting. */
async function untilThere({ client, onboardId, whole, say }) {
  let told = null;
  let last = 'pending';
  for (let tries = 1; tries <= TIMES; tries += 1) {
    try {
      const is = await client.onboardStatus(onboardId);
      last = is.status;
      if (isThere(is)) return is;
      if (is.status === 'failed') throw Object.assign(new Error(`Registration failed: ${untrusted(is.error ?? 'no reason given', 300)}`), { code: 'REGISTRATION_FAILED' });
      if (is.waits && is.message !== told) { told = is.message; say(`  ${untrusted(told, 300)}`); }
    } catch (e) {
      if (e.code === 'REGISTRATION_FAILED' || (e.statusCode >= 400 && e.statusCode < 500 && ![408, 429].includes(e.statusCode))) throw e;
    }
    if (tries % 6 === 0) say(`  Still waiting for a block (${tries / 6} min, ${last}). Ctrl+C is safe: the same command goes on with it.`);
    await new Promise((resolve) => { setTimeout(resolve, AGAIN_MS); });
  }
  const { RegistrationTimeoutError } = require('@junction41/sovagent-sdk/dist/agent.js'); // the whole SDK, and only here
  throw new RegistrationTimeoutError(onboardId, last, whole);
}

/**
 * @param {object} o
 * @param {object} o.client    a client of the SDK. Nobody has to be signed in
 * @param {object} o.key       the key of the listing (signer/): its address, publicKey and signMessage
 * @param {string} o.name      the name as typed, its first part
 * @param {string|null} o.shown   the whole name that the person was shown (new-name.js), or null if Junction41 didn't say it. Another one isn't registered
 * @param {object} [o.facts]   keys.json as it is now: an earlier run may have begun it
 * @param {boolean} [o.takesLight]   the command that was called has `--light`
 * @param {(patch: object) => void} o.save   writes facts to keys.json; undefined takes a field away
 * @param {(line: string) => void} [o.say]
 * @returns {Promise<{identity, iAddress, kind, isTakenOver: boolean}>} throws what the registration throws, with what to do
 */
async function registerIdentity({ client, key, name, shown = null, kind, facts = {}, save, say = () => {}, takesLight = false }) {
  const { address, publicKey } = key; // one that can't be read stops here, before anything is noted
  const done = ({ identity, iAddress }, isTakenOver) => {
    const itsKind = kindOfParent(identity, key.network) ?? kind;
    save({ ...NOTHING_OPEN, identity, iAddress, kind: itsKind });
    return { identity, iAddress, kind: itsKind, isTakenOver };
  };
  const wait = async (onboardId, whole) => {
    try { return await untilThere({ client, onboardId, whole, say }); } catch (e) {
      if (e.code === 'REGISTRATION_FAILED') save({ onboardId: undefined });
      throw e;
    }
  };
  await nodeFor('texts', { takesLight }); // before the name is noted: from then on the way of signing is settled for good
  if (nameBefore(facts).toLowerCase() === leafFromIdentity(name).toLowerCase()) {
    const { is, why, ...found } = await lookAgain({ client, facts, address });
    if (is === 'own') return done(found, true);
    if (is === 'open') {
      say('  Your registration from before goes on.');
      return done(await wait(facts.onboardId, facts.registeringAs ?? facts.identity ?? name), false);
    }
    if (is === 'unknown') throw new Error(`What became of ${facts.registeringAs ?? facts.identity ?? name}, which was being registered here before, couldn't be read (${why}). Run the same command again in a few minutes.`);
  }
  save({ ...NOTHING_OPEN, pendingName: name, kind });
  const whole = shown ?? name;
  try {
    const asked = await client.onboard(name, address, publicKey, kind);
    if (asked.status !== 'challenge' || !asked.challenge || !asked.token) throw new Error('Junction41 answered something else than a challenge. Nothing was registered.');
    if (shown && asked.identity && !identitiesEqual(shown, asked.identity)) {
      throw Object.assign(new Error(`Junction41 would make ${untrusted(asked.identity, 100)} now, and not ${shown}. Nothing was registered. Run the same command again if you want that name.`), { code: 'NAME_DIFFERS' });
    }
    assertNotProtocolMessage(asked.challenge);
    const signature = await key.signMessage(asked.challenge);
    const sent = await client.onboardWithSignature(name, address, publicKey, asked.challenge, asked.token, signature, kind);
    const its = sent.identity ?? asked.identity ?? shown;
    save({ onboardId: sent.onboardId, registeringAs: its ?? undefined });
    say(`  Junction41 registers ${its ?? name}. That takes a block or two, mostly some minutes.`);
    return done(await wait(sent.onboardId, its ?? name), false);
  } catch (e) {
    if (e.code === 'NAME_IN_PROGRESS') {
      e.message = `${whole} is being registered right now. If that is your own registration from before, run the same command again in a few minutes. If it isn't, choose another name.`;
    }
    if (e.code !== 'NAME_TAKEN') throw e;
    const { is, why, ...found } = await ownOf(client, shown ? [shown] : maybeNames(name, kind), address);
    if (is === 'own') return done(found, true);
    if (is === 'unknown') {
      e.message += `. Whether it is yours couldn't be read (${why}): run the same command again in a few minutes.`;
    } else {
      save({ pendingName: undefined }); // it holds no name that belongs to somebody else
      e.message += `, and it doesn't belong to this listing's key. Choose another name.`;
    }
    throw e;
  }
}

module.exports = { NOTHING_OPEN, lookAgain, registerIdentity, timedOut, whoseIdentity };
