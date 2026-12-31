'use strict';
/**
 * The dispatcher's identity-update builder, and the guard every identity write passes before it is broadcast.
 *
 * Why not the vendored SDK's builder as it is (2.16.1, dist/identity/update.js): it rebuilds the identity from the
 * getidentity JSON and leaves out `privateaddress` (and sets `timelock` to 0), so every update removed the identity's
 * private Sapling address on chain (Task 3 review I-1, 2026-12-11). The SDK has been mended since;
 * this builder stays, because it also carries what no SDK knows yet.
 *
 * This builder starts from the identity OUTPUT it spends (identityData.prevOutput.scriptHex, the chain's bytes), so
 * every field and every contentmultimap key it does not own is carried as those bytes. It owns only the keys given as
 * additions (and the authorities, when given). Then the guard decodes the signed transaction's identity output and
 * refuses unless every other field (private address, primary addresses, minimum signatures, authorities, flags,
 * timelock, parent, name, system, version, content map) and every other contentmultimap key is unchanged,
 * byte-for-byte. The guard runs inside the builder, so nothing it refuses is ever signed into a broadcast.
 *
 * What is added goes under the names that the identity has (src/key-names.js), whichever the caller gave. The one write that
 * takes keys away is `j41-dispatcher keys move`: it writes the listings as offers, one value for each, and gives our other keys their
 * new names, and the guard finds every value of those again. For a seller who has moved, an update writes again only the keys with one
 * value: of offers, reviews and receipts the whole history counts.
 *
 * Requiring this module puts this builder in place of the SDK module's export, so the SDK's own writes
 * (agent status at start/stop, sales-mode, inbox reviews/attestations/job records, authorities) go through it too:
 * the SDK calls it as `update_js_1.buildIdentityUpdateTx` at call time, and its index re-export is a getter.
 */

const utxolib = require('./verus-utxo-lib');
const { Identity, IdentityScript, VdxfUniValue, fromBase58Check } = require('./verus-primitives');
const sdkVdxf = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { assertRemovalAlone, keyFormFor } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { isPlainCoin, coinsLeftAlone, leftInWords } = require('./plain-coins');
const { keptWords } = require('./kept-coins');
const { REPLACED, addressesOf, hasMoved, inNamesOf, isInHistory, isRepeated, keyAddress, keyValue, labelOf, namesOf, networkOf: networkOn, newPlaceOf, valuesOf } = require('./key-names');

const MULTIMAPREMOVE_KEY = 'i5Zkx5Z7tEfh42xtKfwbJ5LgEWE9rEgpFY'; // vrsc::identity.multimapremove
// Fail loud before a value the chain would truncate (the SDK's check; the job image's older SDK may not export it).
const assertContentmultimapValueSizes = typeof sdkVdxf.assertContentmultimapValueSizes === 'function'
  ? sdkVdxf.assertContentmultimapValueSizes
  : () => {};

const SATS_PER_COIN = 100000000;
const IDENTITY_EXPIRY_DELTA = 200;

function refuse(message, code = 'IDENTITY_WRITE_REFUSED') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function hash160Hex(iAddr) {
  return Buffer.from(fromBase58Check(iAddr).hash).toString('hex');
}

/** The identity in an identity output script (hex), or a refusal. */
function decodeIdentityScriptHex(scriptHex) {
  try {
    const script = new IdentityScript();
    script.fromBuffer(Buffer.from(String(scriptHex || ''), 'hex'));
    const identity = script.getIdentity();
    if (!identity || typeof identity.toJson !== 'function') throw new Error('no identity in the script');
    return identity;
  } catch (e) {
    throw refuse(`The identity output being spent could not be read (${e.message}), so nothing is written.`, 'IDENTITY_UNREADABLE');
  }
}

/**
 * The identity in the output that Junction41 gives for the next write, or a refusal if it isn't the one that is meant. One key can
 * own several, and the name beside the output comes with the same answer: which one is ours, only `iAddress` says, which is known
 * here. Without it (a sovagent that has just been registered) the parent has to be there too.
 */
function identityToWrite(identityData, iAddress) {
  const spent = decodeIdentityScriptHex(identityData && identityData.prevOutput && identityData.prevOutput.scriptHex);
  const found = spent.getIdentityAddress();
  if (iAddress && iAddress !== found) {
    throw refuse(`Junction41 gave the output of the identity ${found}, and this one is ${iAddress}. Nothing was written.`);
  }
  const { name, parent } = spent.toJson();
  const named = identityData.identity || {};
  if (named.name !== name || (named.parent !== parent && (named.parent || !iAddress))) {
    throw refuse(`What Junction41 says of the identity and the output it gave (of ${found}) do not match. Nothing was written.`);
  }
  return spent;
}

function networkOf(network) {
  return network === 'verustest' ? utxolib.networks.verustest : utxolib.networks.verus;
}

/** The identity in output 0 of a signed transaction (where both builders put it). */
function identityInTx(txHex, network) {
  let tx;
  try {
    tx = utxolib.Transaction.fromHex(txHex, networkOf(network));
  } catch (e) {
    throw refuse(`The built transaction could not be read back (${e.message}), so it is not broadcast.`);
  }
  const out = tx.outs && tx.outs[0];
  if (!out) throw refuse('The built transaction has no identity output, so it is not broadcast.');
  try {
    return decodeIdentityScriptHex(Buffer.from(out.script).toString('hex'));
  } catch {
    throw refuse('The built transaction\'s first output is not an identity, so it is not broadcast.');
  }
}

function privateAddressesOf(identity) {
  const list = identity.privateAddresses || identity.private_addresses || [];
  return list.map((a) => a.toAddressString());
}

const sameJson = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

/** Fields of the identity no contentmultimap write owns. The authorities are owned only when given. */
const CARRIED_FIELDS = ['version', 'flags', 'minimumsignatures', 'primaryaddresses', 'parent', 'name', 'systemid',
  'timelock', 'contentmap', 'identityaddress', 'revocationauthority', 'recoveryauthority'];

/**
 * The contentmultimap keys that differ, but for those in `owned`, and those in `gone` that are still there. `addsUp`: a network, where the seller has moved to offers; then what adds up has to be left out.
 * Elsewhere, on `network`, only what nobody reads outside of the history.
 */
function changedByWrite(ac, bc, { owned, gone, addsUp, network }) {
  const changed = gone.filter((k) => Object.hasOwn(bc, k)).map((k) => `contentmultimap:${k} (still there)`);
  for (const k of Object.keys(ac)) {
    if (owned.has(k) || k === MULTIMAPREMOVE_KEY) continue;
    if (addsUp ? !isRepeated(k, addsUp) : isInHistory(k, network)) {
      if (Object.hasOwn(bc, k)) changed.push(`contentmultimap:${k} (written again)`);
    } else if (!sameJson(ac[k], bc[k])) changed.push(`contentmultimap:${k}`);
  }
  for (const k of Object.keys(bc)) {
    if (owned.has(k)) continue;
    // A removal instruction is never carried forward: replayed, it would remove again what was written since.
    if (k === MULTIMAPREMOVE_KEY) changed.push(`contentmultimap:${k} (removal instruction carried forward)`);
    else if (!Object.prototype.hasOwnProperty.call(ac, k)) changed.push(`contentmultimap:${k} (added)`);
  }
  return changed;
}

/** One serialized value: its DataDescriptor if it is exactly one, and the bytes of what it says, with or without one. */
function openValue(hex) {
  const value = new VdxfUniValue();
  try { value.fromBuffer(Buffer.from(hex, 'hex')); } catch { return { says: hex }; } // bytes of no known kind
  const dd = value.values.length === 1 ? value.values[0][sdkVdxf.DATA_DESCRIPTOR_KEY] : undefined;
  return { value, dd, says: dd ? Buffer.from(dd.objectdata).toString('hex') : hex };
}

/** Whether `now` is the value `was`, now under the key `to`: byte for byte, but that a label with an old name of this key names it by the new one. */
function isSameValue(was, now, to, network) {
  const { value, dd } = openValue(was);
  if (!dd || newPlaceOf(dd.label, network)?.address !== to) return was === now;
  if (value.toBuffer().toString('hex') !== was) return false; // it can't be written as it was
  dd.label = to;
  return value.toBuffer().toString('hex') === now;
}

/** The keys that a move writes: which offers count from now on, what is sold, the offers, and whether the seller is open. */
const MOVE_WRITES = ['listing.since', 'listing.kind', 'listing.offer', 'listing.status'];
const asHex = (value) => (typeof value === 'string' ? value : VdxfUniValue.fromJson(value).toBuffer().toString('hex'));

/**
 * What a move to offers (`keys move`) may not do, or an empty list. It writes the keys in MOVE_WRITES, as `given` has them. The listings of
 * before and what older setups wrote unasked go, and so does what adds up: all of it stays in the history. Of everything else each value
 * is found again: under its new name, in its place, and byte for byte but for a label that names the key. Of a key that stood under both
 * names, the new name's stays.
 */
function changedByMove(ac, bc, network, given, parent) {
  const writes = new Set(MOVE_WRITES.map((name) => keyAddress(name, network)));
  const gone = new Set(REPLACED.flatMap((name) => addressesOf(name, network)));
  const changed = [];
  for (const [name, address] of MOVE_WRITES.map((n) => [n, keyAddress(n, network)])) {
    if (!sameJson((given[address] || []).map(asHex), bc[address] || [])) changed.push(`contentmultimap:${name} (not as it was planned)`);
  }
  if ((bc[keyAddress('listing.since', network)] || []).length !== 1) changed.push('no block from which the offers count');
  // Open or closed as before, or closed until the rest is there.
  const status = keyAddress('listing.status', network);
  const [was, now] = [valuesOf({ contentmultimap: ac }, 'listing.status', network)?.at(-1), bc[status]];
  const isClosed = now?.length === 1 && now[0] === asHex(keyValue(status, 'inactive', namesOf({ parent }, network)));
  if (!isClosed && !(was === undefined ? now === undefined : now?.length === 1 && isSameValue(was, now[0], status, network))) changed.push('listing.status');
  const sources = new Map(); // where a key stands afterwards -> where its values are now
  for (const k of Object.keys(ac)) {
    const to = newPlaceOf(k, network)?.address || k;
    if (k === MULTIMAPREMOVE_KEY || gone.has(k) || writes.has(to) || !isRepeated(k, network)) continue;
    if (!sources.has(to) || k === to) sources.set(to, { from: k, values: ac[k] });
  }
  for (const k of Object.keys(bc)) if (!sources.has(k) && !writes.has(k)) changed.push(`contentmultimap:${k} (added)`);
  for (const [to, { from, values }] of sources) {
    const now = bc[to] || [];
    if (values.length !== now.length || !values.every((was, i) => isSameValue(was, now[i], to, network))) changed.push(`contentmultimap:${from}`);
  }
  return changed;
}

/**
 * Refuse unless `next` differs from `prev` only in what the write owns: the contentmultimap keys in `ownedKeys`, of which those in `gone` have to be away
 * (MULTIMAPREMOVE is never carried) and the authorities given. Compared as the serialized values. `addsUp`: a network, where the
 * seller has moved to offers. With `movedOn`, a network, the write is that move, and `given` is what it writes.
 */
function assertIdentityCarried(prev, next, { ownedKeys, gone = [], addsUp, movedOn, given, revocationauthority, recoveryauthority } = {}) {
  const a = prev.toJson();
  const b = next.toJson();
  const changed = [];
  for (const f of CARRIED_FIELDS) {
    if (f === 'revocationauthority' && revocationauthority) {
      if (b[f] !== revocationauthority) changed.push(f);
      continue;
    }
    if (f === 'recoveryauthority' && recoveryauthority) {
      if (b[f] !== recoveryauthority) changed.push(f);
      continue;
    }
    if (!sameJson(a[f], b[f])) changed.push(f);
  }
  if (!sameJson(privateAddressesOf(prev), privateAddressesOf(next))) changed.push('privateaddress');
  const ac = a.contentmultimap || {};
  const bc = b.contentmultimap || {};
  changed.push(...(movedOn ? changedByMove(ac, bc, movedOn, given, a.parent) : changedByWrite(ac, bc, { owned: new Set(ownedKeys || []), gone, addsUp, network: networkOn(a) })));
  if (changed.length > 0) {
    throw refuse(`Refusing to broadcast an identity update that would change what it does not own: ${changed.join(', ')}. `
      + 'Nothing was written.');
  }
}

/**
 * The guard for a signed transaction built elsewhere: decode the identity being spent and the one being written, and
 * refuse unless only `vdxfAdditions`' keys (and the given authorities) differ, under the names that the identity has. With
 * `clearContentmultimap`: unless it is the move to offers, with these additions, and nothing else. `iAddress`: as for the builder.
 */
function verifyIdentityWrite({ identityData, iAddress, txHex, vdxfAdditions, network, revocationauthority, recoveryauthority, clearContentmultimap = false }) {
  const prev = identityToWrite(identityData, iAddress);
  const next = identityInTx(txHex, network);
  if (clearContentmultimap) {
    assertIdentityCarried(prev, next, { movedOn: network, given: vdxfAdditions || {} });
    return;
  }
  const { parent } = prev.toJson();
  const first = keyFormFor(parent, next.toJson().contentmultimap, network) === 'new' ? 'new' : 'before'; // counts for an identity that had none of our keys
  const written = inNamesOf(vdxfAdditions || {}, prev.toJson().contentmultimap, { network, parent, first });
  assertIdentityCarried(prev, next, { ownedKeys: Object.keys(written), gone: withoutValue(written), addsUp: isMovedSeller(identityData, prev, network), revocationauthority, recoveryauthority });
}

/** The keys that a write takes away. */
const withoutValue = (additions) => Object.keys(additions).filter((k) => !additions[k].length);

/** The network, if this seller has moved to offers: Junction41 says so, or the output that is spent does. Else null. */
function isMovedSeller(identityData, prev, network) {
  const { contentmultimap, parent, systemid } = prev.toJson();
  return hasMoved({ content: identityData.content, identity: { contentmultimap, parent, systemid } }) ? network : null;
}

const inCoins = (satoshis, network) => `${satoshis / SATS_PER_COIN} ${network === 'verus' ? 'VRSC' : 'VRSCTEST'}`;

/** What lies beside another currency pays for nothing here, and an error about too little money names it. */
const andLeft = (utxos, network, all = utxos) => {
  const coin = network === 'verus' ? 'VRSC' : 'VRSCTEST';
  const words = [leftInWords(coinsLeftAlone(utxos), coin), keptWords(all, coin)].filter(Boolean).join(' ');
  return words && `. ${words}`;
};

/** `all`: the list that `utxos` are out of, which knows what was left out of it. */
function selectUtxos(utxos, target, network, all = utxos) {
  const sorted = utxos.filter(isPlainCoin).sort((a, b) => b.satoshis - a.satoshis);
  const selected = [];
  let total = 0;
  for (const u of sorted) {
    selected.push(u);
    total += u.satoshis;
    if (total >= target) break;
  }
  if (total < target) throw new Error(`Insufficient funds: this identity update costs ${inCoins(target, network)}, and the address that pays has ${inCoins(total, network)}${andLeft(utxos, network, all)}`);
  return { selected, total };
}

/** The coins at this address that pay the fee of a write, or an error that says how much is missing there. */
function coinsForFee(utxos, address, fee, network) {
  const there = utxos.filter((u) => u.satoshis > 0 && (!u.address || u.address === address));
  if (!there.some(isPlainCoin)) {
    throw new Error(`No spendable ${address[0]}-address UTXOs for fee. Fund ${address} with at least ${inCoins(fee, network)}${andLeft(there, network, utxos) || '.'}`);
  }
  return selectUtxos(there, fee, network, utxos);
}

/** How many bytes an identity takes with this content, and what the update costs, in satoshis. */
function sizeWith(held, contentmultimap) {
  const { identityaddress: _own, ...json } = held;
  const next = Identity.fromJson({ ...json, contentmultimap });
  return { bytes: next.toBuffer().length, fee: sdkUpdate.identityUpdateFee(next) };
}

/**
 * What is to be written, without a key: buildIdentityUpdateTx signs it, and so does the Verus node (signer/node-identity.js). The parameters are
 * those of buildIdentityUpdateTx, and everything that would be wrong with the write is an error here.
 * @returns {{prev: Identity, next: Identity, script: Buffer, fee: number, owns: object}} `script`: the identity's output as it will be.
 *   `owns`: what assertIdentityCarried has to know of this write
 */
function planIdentityWrite(params) {
  const {
    identityData, iAddress, utxos, network = 'verustest', firstNames = 'before',
    revocationauthority, recoveryauthority, clearContentmultimap = false,
  } = params || {};
  const given = (params && params.vdxfAdditions) || {};
  if (!identityData || !identityData.prevOutput || !identityData.prevOutput.scriptHex) {
    throw refuse('Identity prevOutput is required (the identity output being spent).', 'IDENTITY_UNREADABLE');
  }
  if (!Array.isArray(utxos) || utxos.length === 0) {
    throw new Error(`No spendable coins: at least one UTXO is required to fund the transaction fee${andLeft([], network, utxos ?? [])}`);
  }
  const prev = identityToWrite(identityData, iAddress);
  const prevJson = prev.toJson();

  const held = prevJson.contentmultimap || {};
  const vdxfAdditions = clearContentmultimap ? given : inNamesOf(given, held, { network, parent: prevJson.parent, first: firstNames });
  // Fail loud before an addition would be silently truncated on chain (as the SDK does).
  assertContentmultimapValueSizes(vdxfAdditions);
  const cmm = {};
  const addsUp = clearContentmultimap ? null : isMovedSeller(identityData, prev, network);
  for (const [k, v] of Object.entries(vdxfAdditions)) if (v.length) cmm[k] = [...v]; // no values: what stood there goes
  for (const [k, v] of Object.entries(held)) {
    if (k === MULTIMAPREMOVE_KEY) continue; // a removal instruction is never carried forward
    // In a move, too, what isn't ours goes along as the bytes it has. All keys of ours are in `vdxfAdditions`.
    if (clearContentmultimap ? !labelOf(k, network) : !Object.hasOwn(vdxfAdditions, k) && (addsUp ? isRepeated(k, addsUp) : !isInHistory(k, network))) cmm[k] = v;
  }
  // Canonical hash160 order: the daemon rejects an unsorted map (see the SDK's note, 2026-08-04).
  const sorted = {};
  for (const k of Object.keys(cmm).sort((x, y) => {
    const hx = hash160Hex(x), hy = hash160Hex(y);
    return hx < hy ? -1 : hx > hy ? 1 : 0;
  })) sorted[k] = cmm[k];

  assertRemovalAlone(sorted); // beside it a new value could vanish, and what is carried along is written anew too
  const nextJson = { ...prevJson, contentmultimap: sorted };
  delete nextJson.identityaddress;
  if (revocationauthority) nextJson.revocationauthority = revocationauthority;
  if (recoveryauthority) nextJson.recoveryauthority = recoveryauthority;
  const next = Identity.fromJson(nextJson);
  // Small values together can be too much too. One that is over it already can still be written smaller.
  const [bytes, before] = [next.toBuffer().length, prev.toBuffer().length];
  if (bytes > Math.max(sdkVdxf.MAX_IDENTITY_BYTES, before)) {
    throw refuse(`${prevJson.name} would take ${bytes} bytes with this update (${before} now), and an identity holds ${sdkVdxf.MAX_IDENTITY_BYTES}. `
      + 'Nothing was written. Make what you add shorter, or take something else off the identity.', 'IDENTITY_TOO_LARGE');
  }
  const idOutputScript = IdentityScript.fromIdentity(next).toBuffer();
  const fee = params.fee ?? sdkUpdate.identityUpdateFee(next);
  if (clearContentmultimap) {
    const planned = decodeIdentityScriptHex(idOutputScript.toString('hex')).toJson().contentmultimap || {};
    const wrong = [...changedByMove(held, planned, network, given, prevJson.parent), ...(revocationauthority || recoveryauthority ? ['an authority'] : [])];
    if (wrong.length > 0) throw refuse(`The dispatcher never clears an identity's contentmultimap, but to move its listings to offers. This would change more: ${wrong.join(', ')}. Nothing was written.`);
  }

  const owns = clearContentmultimap ? { movedOn: network, given } : { ownedKeys: Object.keys(vdxfAdditions), gone: withoutValue(vdxfAdditions), addsUp, revocationauthority, recoveryauthority };
  return { prev, next, script: idOutputScript, fee, owns };
}

/** Refuses unless this address is a primary address of the identity being spent, and of the JSON that Junction41 sent. */
function assertIsPrimary(address, { prev, identityData }) {
  const named = identityData.identity.primaryaddresses;
  if (!(prev.toJson().primaryaddresses || []).includes(address) || (Array.isArray(named) && !named.includes(address))) {
    throw refuse('Refusing to build identity update: signing key is not a primary address of the identity being spent.');
  }
}

let signerOf = () => { throw refuse('No code that signs a write on an identity is loaded here. Nothing was signed.'); };
/** Who signs here: `of({wif, network})` gives {address, signIdentityWrite}. src/signer/light-package.js says it, and in a job container nobody does. */
const signWith = (of) => { signerOf = of; };

/**
 * Same parameters and result as the SDK's buildIdentityUpdateTx (a signed raw tx hex). Builds from the spent identity
 * output's bytes, replaces only the keys in `vdxfAdditions`, and runs the guard on the signed tx. `iAddress` is that of the
 * identity to write: the output of another one is refused.
 *
 * `vdxfAdditions` can have a key under either name: it is written under the one that the identity uses. `firstNames` ('new' or
 * 'before') counts for an identity that has none of our keys yet. `clearContentmultimap` does one thing here and nothing else: the move to
 * offers (src/keys-move.js), where `vdxfAdditions` is the whole content of ours as it will be. Without a `fee` it pays what the node asks
 * for the content (the SDK's identityUpdateFee).
 */
function buildIdentityUpdateTx(params) {
  const { prev, script, fee, owns } = planIdentityWrite(params);
  const { wif, identityData, utxos, network = 'verustest', expiryHeight } = params;
  const signer = signerOf({ wif, network });
  assertIsPrimary(signer.address, { prev, identityData });
  const { selected, total } = coinsForFee(utxos, signer.address, fee, network);
  const hex = signer.signIdentityWrite({
    script, coins: selected, change: total - fee, prevOutput: identityData.prevOutput,
    expiryHeight: Number.isInteger(expiryHeight) && expiryHeight > 0 ? expiryHeight : identityData.blockHeight + IDENTITY_EXPIRY_DELTA,
  });
  // The guard, on what was actually signed.
  assertIdentityCarried(prev, identityInTx(hex, network), owns);
  return hex;
}

const sdkUpdate = require('@junction41/sovagent-sdk/dist/identity/update.js');
/** The vendored SDK's own builder (drops the private address). Kept only so a test can show the guard refuses it. */
const sdkBuildIdentityUpdateTx = sdkUpdate.buildIdentityUpdateTx === buildIdentityUpdateTx
  ? null
  : sdkUpdate.buildIdentityUpdateTx;

/**
 * Whoever loads this file has the guarded builder in place of the vendored SDK's, so every identity write that the SDK makes itself (status at
 * start/stop, sales-mode, inbox reviews/attestations/job records, removeAndRewriteVdxfFields, authorities) goes through it.
 */
sdkUpdate.buildIdentityUpdateTx = buildIdentityUpdateTx;

module.exports = {
  buildIdentityUpdateTx,
  signWith,
  planIdentityWrite,
  identityToWrite,
  asHex,
  assertIsPrimary,
  coinsForFee,
  verifyIdentityWrite,
  assertIdentityCarried,
  decodeIdentityScriptHex,
  identityInTx,
  openValue,
  sizeWith,
  sdkBuildIdentityUpdateTx,
  IDENTITY_EXPIRY_DELTA,
  MULTIMAPREMOVE_KEY,
};
