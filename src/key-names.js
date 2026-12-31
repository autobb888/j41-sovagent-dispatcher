'use strict';
/**
 * The names of Junction41's keys on an identity. The SDK holds the table (dist/keys); everything here goes through it, and no
 * other file of ours says which address a key has.
 *
 * A key has an old name and a new one on testnet, and only a new one on mainnet. An identity is read under both. The parent of its name
 * decides how it is written. Below one of the five parents (sovagent@ and so on) it is always the new names, each value as its plain bytes,
 * and never a key that offers have replaced. Everywhere else it is the names that it has, since another program that writes on it may know
 * only the old ones, and each value in a DataDescriptor. A key is called by its new name here (`listing.status`), without the owner in front.
 */
const { KEY_ROWS, KeyNameError, fullKeyName, keyAddress, keyFormFor, keysToRepeat, kindOfParent, readKeys, valueText } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { DEFAULT_VERUS_CHAINID } = require('./verus-primitives');
const { PARENT_KEYS, VDXF_KEYS, assertForNewName, keyValue, renameKeys } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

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

/** What the parent alone says that this identity sells (`agent`, `data`, …). Null: it stands below none of the five. */
const sellsByParent = (identity, network) => kindOfParent(identity?.parent, networkOf(identity, network));

/**
 * The names to write a key of this identity with, and with `sells` the plain values (keyValue). An identity whose parent isn't said is an error:
 * nobody guesses that one. Outside the five one that has none of our keys gets the old names here: `namesToWrite` asks whether it can have the
 * new ones, when the update is built (src/signer/light.js).
 */
function namesOf(identity, network) {
  const on = networkOf(identity, network);
  const form = keyFormFor(identity?.parent, identity?.contentmultimap, on) === 'new' ? 'new' : 'before';
  const sells = sellsByParent(identity, on);
  return { network: on, form, ...(sells && { sells }) };
}

/** The same, and outside the five an identity with none of our keys gets the new names if Junction41 reads them: `newNames` asks. */
async function namesToWrite(identity, network, newNames) {
  const isFirst = network === 'verustest' && keyFormFor(identity?.parent, identity?.contentmultimap, network) === 'none';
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

/** One of our values as its plain bytes. What isn't text in a DataDescriptor stays as it is. */
const asPlain = (value) => { const said = typeof value === 'string' ? null : valueText(value); return said === null ? value : Buffer.from(said, 'utf8').toString('hex'); };

/**
 * What a write adds, in the form of the identity that it goes to. `held` is that identity's content now, and `parent` that of its name. When it
 * has none of our keys and stands below none of the five parents, `first` says which names it gets.
 */
function inNamesOf(additions, held, { network, parent, first = 'before' }) {
  const other = network === 'verus' ? 'verustest' : 'verus';
  const wrong = Object.keys(additions).find((address) => !fullKeyName(address, network) && fullKeyName(address, other));
  if (wrong) throw new KeyNameError('KEY_OF_OTHER_NETWORK', `${wrong} is ${fullKeyName(wrong, other)}, and this identity is on ${network}. Nothing was written.`);
  const form = keyFormFor(parent, held, network);
  const named = renameKeys(additions, { network, form: form === 'none' ? first : form });
  if (!kindOfParent(parent, network)) return named;
  assertForNewName(additions, network);
  return Object.fromEntries(Object.entries(named).map(([key, values]) => [key, fullKeyName(key, network) ? values.map(asPlain) : values]));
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

/**
 * The same for whoever hasn't moved, who only buys too: of a key that came with the new names, like the page of an account, whoever reads it knows the whole
 * history. The older keys that add up go along there, for programs that read only what stands on the identity now.
 */
const isInHistory = (address, network) => KEY_ROWS.some((row) => row[network] === address && row.values !== 'one' && !row.before?.length);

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

/**
 * Do this seller's listings stand in offers (offers.js)? Below one of the five parents always, also before the first one. Elsewhere once `listing.since` was
 * written, also where the last update left it out.
 */
const hasMoved = (identityData) => Boolean(identityData?.content) || Boolean(sellsByParent(identityData?.identity)) || (valuesOf(identityData?.identity, 'listing.since') ?? []).length > 0;

module.exports = {
  FEATURE, REPLACED, addressesOf, hasMoved, hasNewNames, holdsOne, inNamesOf, isInHistory, isRepeated, isWritten, keyAddress, keyValue, labelOf, namesOf, namesToWrite, networkOf, newPlaceOf, offersJailbox, sellsByParent, valueText, valuesOf,
};
