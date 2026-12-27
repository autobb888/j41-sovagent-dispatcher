'use strict';
/**
 * The names of Junction41's keys on an identity. The SDK holds the table (dist/keys); everything here goes through it, and no
 * other file of ours says which address a key has.
 *
 * A key has an old name and a new one on testnet, and only a new one on mainnet. An identity is read under both. It is written
 * under the names it has: another program that writes on it may know only the old ones. A key is called by its new name here
 * (`listing.status`), without the owner in front.
 */
const { KEY_ROWS, KeyNameError, formOf, fullKeyName, keyAddress, keysToRepeat, readKeys } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { DEFAULT_VERUS_CHAINID } = require('./verus-primitives');
const { PARENT_KEYS, VDXF_KEYS, renameKeys } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

/** What Junction41 lists at /v1/version once it reads the new names. Before that, whatever stands under them is lost to it. */
const FEATURE = 'vdxf.key-names-v2';

/** The network of an identity: the one given, or the one that it says itself. */
const networkOf = (identity, network) => network || (identity?.systemid === DEFAULT_VERUS_CHAINID ? 'verus' : 'verustest');

/** Every address where the values of a key may stand, the newest name first. A key that came with the new names has only one. */
function addressesOf(name, network) {
  const addresses = [keyAddress(name, network)];
  try { addresses.push(keyAddress(name, network, 'before')); } catch (e) {
    if (e.code !== 'NO_OLD_NAME') throw e;
  }
  return [...new Set(addresses)];
}

/**
 * The names to write a key of this identity with. One that has none of our keys gets the old names here: `namesToWrite` asks
 * whether it can have the new ones, when the update is built (src/signer/light.js).
 */
function namesOf(identity, network) {
  const on = networkOf(identity, network);
  return { network: on, form: formOf(identity?.contentmultimap, on) === 'new' ? 'new' : 'before' };
}

/** The same, and an identity with none of our keys gets the new names if Junction41 reads them: `newNames` asks. */
async function namesToWrite(identity, network, newNames) {
  const isFirst = network === 'verustest' && formOf(identity?.contentmultimap, network) === 'none';
  return isFirst ? { network, form: await newNames() ? 'new' : 'before' } : namesOf(identity, network);
}

/**
 * The values of one of our keys, from under either name, or null if the identity doesn't have it. A value that is null stays
 * in the list: it is there, and can't be read.
 */
function valuesOf(identity, name, network) {
  const cmm = identity?.contentmultimap;
  if (!cmm || typeof cmm !== 'object') return null;
  const on = networkOf(identity, network);
  const held = addressesOf(name, on).filter((address) => Object.hasOwn(cmm, address)).map((address) => [address, cmm[address] ?? [null]]);
  return held.length > 0 ? readKeys(Object.fromEntries(held), on)[keyAddress(name, on)] : null;
}

/**
 * What a write adds, under the names of the identity that it goes to. `held` is that identity's content now. When it has none
 * of our keys, `first` says which names it gets.
 */
function inNamesOf(additions, held, { network, first = 'before' }) {
  const other = network === 'verus' ? 'verustest' : 'verus';
  const wrong = Object.keys(additions).find((address) => !fullKeyName(address, network) && fullKeyName(address, other));
  if (wrong) throw new KeyNameError('KEY_OF_OTHER_NETWORK', `${wrong} is ${fullKeyName(wrong, other)}, and this identity is on ${network}. Nothing was written.`);
  const form = formOf(held, network);
  return renameKeys(additions, { network, form: form === 'none' ? first : form });
}

/** Where a key stands after a move, and how many values it can have; null for a key that a move leaves as it is. */
function newPlaceOf(address, network) {
  const [to] = Object.keys(readKeys({ [address]: [] }, network));
  return to === address ? null : { address: to, values: KEY_ROWS.find((row) => row[network] === to).values };
}

/** Whether a key holds one thing, so that of several values the last one counts. The others hold a list, or aren't ours. */
const holdsOne = (address, network) => KEY_ROWS.find((row) => row[network] === address)?.values === 'one';

/**
 * Whether an update of a seller who has moved to offers writes this key again, although it changes nothing there: every key with one
 * value, and every key that isn't ours. Of the others the whole history counts, and an old value that is written again would be the newest.
 */
const isRepeated = (address, network) => Object.hasOwn(keysToRepeat({ [address]: [] }, network), address);

/** Whether programs write this key by now. One that isn't there yet has its address, and its name isn't on the chain. */
const isWritten = (name) => KEY_ROWS.some((row) => row.name === name && row.used !== false);

/** Whether this Junction41 reads the new names. No answer is a no. */
const hasNewNames = (apiUrl) => require('@junction41/sovagent-sdk/dist/backend-features.js').hasFeature(apiUrl, FEATURE);

const OLD_LABELS = new Map([
  ...Object.entries(VDXF_KEYS).flatMap(([group, fields]) => Object.entries(fields).map(([field, address]) => [address, `${group}.${field}`])),
  ...Object.entries(PARENT_KEYS).map(([group, address]) => [address, `LEGACY:${group}`]),
]);

/** What a person sees for a key, without the owner of the name; null for a key that isn't ours. */
function labelOf(address, network) {
  const name = fullKeyName(address, network);
  return name && (OLD_LABELS.get(address) || name.slice(name.indexOf('::') + 2));
}

/** Whether the identity offers the jailbox. That key has no new name, so on mainnet nobody has it. */
const offersJailbox = (cmm, network) => network === 'verustest' && [VDXF_KEYS.workspace.capability, PARENT_KEYS.workspace].some((address) => Boolean(cmm[address]));

/** Keys that offers have replaced. What stood in the second and third was written by older setups without a question, and is nobody's promise. */
const REPLACED = ['agent.services', 'terms.dispute', 'terms.policy'];

/** Has this seller moved to offers (offers.js)? Once `listing.since` was written they have, also where the last update left it out. */
const hasMoved = (identityData) => Boolean(identityData?.content) || (valuesOf(identityData?.identity, 'listing.since') ?? []).length > 0;

module.exports = {
  FEATURE, REPLACED, addressesOf, hasMoved, hasNewNames, holdsOne, inNamesOf, isRepeated, isWritten, keyAddress, labelOf, namesOf, namesToWrite, networkOf, newPlaceOf, offersJailbox, valuesOf,
};
