'use strict';
/**
 * The dispatcher's identity-update builder, and the guard every identity write passes before it is broadcast.
 *
 * Why not the vendored SDK's builder as it is (2.16.1, dist/identity/update.js): it rebuilds the identity from the
 * getidentity JSON and leaves out `privateaddress` (and sets `timelock` to 0), so every update removed the identity's
 * private Sapling address on chain (Task 3 review I-1, 2026-12-11). The SDK source is fixed (wt-sdk-ar 4c80eba) but
 * not published; the dispatcher must not depend on an unpublished SDK.
 *
 * This builder starts from the identity OUTPUT it spends (identityData.prevOutput.scriptHex, the chain's bytes), so
 * every field and every contentmultimap key it does not own is carried as those bytes. It owns only the keys given as
 * additions (and the authorities, when given). Then the guard decodes the signed transaction's identity output and
 * refuses unless every other field (private address, primary addresses, minimum signatures, authorities, flags,
 * timelock, parent, name, system, version, content map) and every other contentmultimap key is unchanged,
 * byte-for-byte. The guard runs inside the builder, so nothing it refuses is ever signed into a broadcast.
 *
 * What is added goes under the names that the identity has (src/key-names.js), whichever the caller gave. The one write that
 * takes keys away is `j41-dispatcher keys move`: it gives our old keys their new names, and the guard finds every value again.
 *
 * Requiring this module puts this builder in place of the SDK module's export, so the SDK's own writes
 * (agent status at start/stop, sales-mode, inbox reviews/attestations/job records, authorities) go through it too:
 * the SDK calls it as `update_js_1.buildIdentityUpdateTx` at call time, and its index re-export is a getter.
 */

const utxolib = require('./verus-utxo-lib');
const { Identity, IdentityScript, VdxfUniValue, fromBase58Check } = require('./verus-primitives');
const sdkVdxf = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { formOf } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { inNamesOf, labelOf, newPlaceOf } = require('./key-names');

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

/** The contentmultimap keys that differ, but for those in `owned`. */
function changedByWrite(ac, bc, owned) {
  const changed = [];
  for (const k of Object.keys(ac)) {
    if (owned.has(k) || k === MULTIMAPREMOVE_KEY) continue;
    if (!sameJson(ac[k], bc[k])) changed.push(`contentmultimap:${k}`);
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

/**
 * What a move of our old keys to their new names (`keys move`) may not do, or an empty list. Our old keys go, and each value is
 * found again under the new name, in its place and byte for byte but for a label that names the key. A key that stood under both
 * names: of one that has a single value the new name's stays; of one that has many, each stays, and what they both say stands
 * there once. Everything else is as it was.
 */
function changedByMove(ac, bc, network) {
  const sources = new Map(); // where a key stands afterwards -> where its values are now
  let moves = 0;
  for (const k of Object.keys(ac)) {
    if (k === MULTIMAPREMOVE_KEY) continue;
    const place = newPlaceOf(k, network);
    if (place) moves += 1;
    const to = place ? place.address : k;
    sources.set(to, [...(sources.get(to) || []), { from: k, values: ac[k], many: place?.values === 'many' }]);
  }
  if (moves === 0) return ['no key of it has an old name'];
  const changed = Object.keys(bc).filter((k) => !sources.has(k)).map((k) => `contentmultimap:${k} (added)`);
  for (const [to, all] of sources) {
    const now = bc[to] || [];
    const isSame = (was, value) => value !== undefined && isSameValue(was, value, to, network);
    const isSameList = (list) => list.length === now.length && list.every((was, i) => isSame(was, now[i]));
    let ok;
    if (all.length === 1) ok = isSameList(all[0].values);
    else if (!all.some((s) => s.many)) ok = isSameList(all.find((s) => s.from === to).values);
    else {
      const said = now.map((v) => openValue(v).says);
      ok = new Set(said).size === said.length
        && all.every((s) => s.values.every((was) => said.includes(openValue(was).says)))
        && now.every((v) => all.some((s) => s.values.some((was) => isSame(was, v))));
    }
    if (!ok) changed.push(...all.map((s) => `contentmultimap:${s.from}`));
  }
  return changed;
}

/**
 * Refuse unless `next` differs from `prev` only in what the write owns: the contentmultimap keys in `ownedKeys`
 * (MULTIMAPREMOVE is never carried) and the authorities given. Compared as the serialized values. With `movedOn`, a network,
 * the write is a move there of our old keys to their new names, and owns nothing else.
 */
function assertIdentityCarried(prev, next, { ownedKeys, movedOn, revocationauthority, recoveryauthority } = {}) {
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
  changed.push(...(movedOn ? changedByMove(ac, bc, movedOn) : changedByWrite(ac, bc, new Set(ownedKeys || []))));
  if (changed.length > 0) {
    throw refuse(`Refusing to broadcast an identity update that would change what it does not own: ${changed.join(', ')}. `
      + 'Nothing was written.');
  }
}

/**
 * The guard for a signed transaction built elsewhere: decode the identity being spent and the one being written, and
 * refuse unless only `vdxfAdditions`' keys (and the given authorities) differ, under the names that the identity has. With
 * `clearContentmultimap`: unless it is a move of our old keys to their new names and nothing else. `iAddress`: as for the builder.
 */
function verifyIdentityWrite({ identityData, iAddress, txHex, vdxfAdditions, network, revocationauthority, recoveryauthority, clearContentmultimap = false }) {
  const prev = identityToWrite(identityData, iAddress);
  const next = identityInTx(txHex, network);
  if (clearContentmultimap) {
    assertIdentityCarried(prev, next, { movedOn: network });
    return;
  }
  const first = formOf(next.toJson().contentmultimap, network) === 'new' ? 'new' : 'before'; // counts for an identity that had none of our keys
  const ownedKeys = Object.keys(inNamesOf(vdxfAdditions || {}, prev.toJson().contentmultimap, { network, first }));
  assertIdentityCarried(prev, next, { ownedKeys, revocationauthority, recoveryauthority });
}

const inCoins = (satoshis, network) => `${satoshis / SATS_PER_COIN} ${network === 'verus' ? 'VRSC' : 'VRSCTEST'}`;

function selectUtxos(utxos, target, network) {
  const sorted = [...utxos].sort((a, b) => b.satoshis - a.satoshis);
  const selected = [];
  let total = 0;
  for (const u of sorted) {
    selected.push(u);
    total += u.satoshis;
    if (total >= target) break;
  }
  if (total < target) throw new Error(`Insufficient funds: this identity update costs ${inCoins(target, network)}, and the address that pays has ${inCoins(total, network)}`);
  return { selected, total };
}

/**
 * Same parameters and result as the SDK's buildIdentityUpdateTx (a signed raw tx hex). Builds from the spent identity
 * output's bytes, replaces only the keys in `vdxfAdditions`, and runs the guard on the signed tx. `iAddress` is that of the
 * identity to write: the output of another one is refused.
 *
 * `vdxfAdditions` can have a key under either name: it is written under the one that the identity uses. `firstNames` ('new' or
 * 'before') counts for an identity that has none of our keys yet. `clearContentmultimap` does one thing here and nothing else:
 * `vdxfAdditions` is the whole content with our old keys under their new names (the SDK's moveToNewKeys). Without a `fee` it
 * pays what the node asks for the content (the SDK's identityUpdateFee).
 */
function buildIdentityUpdateTx(params) {
  const {
    wif, identityData, iAddress, utxos, network = 'verustest', firstNames = 'before',
    revocationauthority, recoveryauthority, clearContentmultimap = false,
  } = params || {};
  const given = (params && params.vdxfAdditions) || {};
  if (!identityData || !identityData.prevOutput || !identityData.prevOutput.scriptHex) {
    throw refuse('Identity prevOutput is required (the identity output being spent).', 'IDENTITY_UNREADABLE');
  }
  if (!Array.isArray(utxos) || utxos.length === 0) {
    throw new Error('At least one UTXO is required to fund the transaction fee');
  }
  const prev = identityToWrite(identityData, iAddress);
  const prevJson = prev.toJson();
  const named = identityData.identity;

  const held = prevJson.contentmultimap || {};
  const vdxfAdditions = clearContentmultimap ? given : inNamesOf(given, held, { network, first: firstNames });
  // Fail loud before an addition would be silently truncated on chain (as the SDK does).
  assertContentmultimapValueSizes(vdxfAdditions);
  const cmm = {};
  for (const [k, v] of Object.entries(vdxfAdditions)) cmm[k] = [...v];
  for (const [k, v] of Object.entries(held)) {
    if (k === MULTIMAPREMOVE_KEY) continue; // a removal instruction is never carried forward
    // In a move, too, what isn't ours goes along as the bytes it has. All keys of ours are in `vdxfAdditions`.
    if (clearContentmultimap ? !labelOf(k, network) : !Object.hasOwn(vdxfAdditions, k)) cmm[k] = v;
  }
  // Canonical hash160 order: the daemon rejects an unsorted map (see the SDK's note, 2026-08-04).
  const sorted = {};
  for (const k of Object.keys(cmm).sort((x, y) => {
    const hx = hash160Hex(x), hy = hash160Hex(y);
    return hx < hy ? -1 : hx > hy ? 1 : 0;
  })) sorted[k] = cmm[k];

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
    const wrong = [...changedByMove(held, planned, network), ...(revocationauthority || recoveryauthority ? ['an authority'] : [])];
    if (wrong.length > 0) throw refuse(`The dispatcher never clears an identity's contentmultimap, but to give Junction41's keys their new names. This would change more: ${wrong.join(', ')}. Nothing was written.`);
  }

  const net = networkOf(network);
  const keyPair = utxolib.ECPair.fromWIF(wif, net);
  try {
    const agentAddress = keyPair.getAddress();
    const agentScript = utxolib.address.toOutputScript(agentAddress, net);
    // Refuse to sign unless this key is a primary address of the identity being spent (and of the JSON J41 sent).
    const primaries = prevJson.primaryaddresses || [];
    if (!primaries.includes(agentAddress)
      || (Array.isArray(named.primaryaddresses) && !named.primaryaddresses.includes(agentAddress))) {
      throw refuse('Refusing to build identity update: signing key is not a primary address of the identity being spent.');
    }
    const rUtxos = utxos.filter((u) => u.satoshis > 0 && (!u.address || u.address === agentAddress));
    if (rUtxos.length === 0) {
      throw new Error(`No spendable R-address UTXOs for fee. Fund ${agentAddress} with at least ${inCoins(fee, network)}.`);
    }
    const { selected, total } = selectUtxos(rUtxos, fee, network);

    const txb = new utxolib.TransactionBuilder(net);
    txb.setVersion(4);
    const expiry = (Number.isInteger(params.expiryHeight) && params.expiryHeight > 0)
      ? params.expiryHeight
      : (identityData.blockHeight + IDENTITY_EXPIRY_DELTA);
    txb.setExpiryHeight(expiry);
    txb.setVersionGroupId(0x892f2085);
    txb.addOutput(idOutputScript, 0);
    for (const u of selected) txb.addInput(Buffer.from(u.txid, 'hex').reverse(), u.vout, 0xffffffff, agentScript);
    const change = total - fee;
    if (change > 0) txb.addOutput(agentScript, change);
    const prevScript = Buffer.from(identityData.prevOutput.scriptHex, 'hex');
    txb.addInput(Buffer.from(identityData.prevOutput.txid, 'hex').reverse(), identityData.prevOutput.vout, 0xffffffff, prevScript);
    const SIGHASH_ALL = utxolib.Transaction.SIGHASH_ALL;
    for (let i = 0; i < selected.length; i++) txb.sign(i, keyPair, undefined, SIGHASH_ALL, selected[i].satoshis);
    txb.sign(selected.length, keyPair, undefined, SIGHASH_ALL, Math.round((identityData.prevOutput.value || 0) * SATS_PER_COIN));
    const hex = txb.build().toHex();

    // The guard, on what was actually signed.
    assertIdentityCarried(prev, identityInTx(hex, network), clearContentmultimap
      ? { movedOn: network }
      : { ownedKeys: Object.keys(vdxfAdditions), revocationauthority, recoveryauthority });
    return hex;
  } finally {
    try {
      const d = keyPair.d;
      if (d && d.words && typeof d.words.fill === 'function') d.words.fill(0);
    } catch { /* best-effort */ }
  }
}

const sdkUpdate = require('@junction41/sovagent-sdk/dist/identity/update.js');
/** The vendored SDK's own builder (drops the private address). Kept only so a test can show the guard refuses it. */
const sdkBuildIdentityUpdateTx = sdkUpdate.buildIdentityUpdateTx === buildIdentityUpdateTx
  ? null
  : sdkUpdate.buildIdentityUpdateTx;

/**
 * Put the guarded builder in place of the vendored SDK's, so every identity write the SDK makes itself (status at
 * start/stop, sales-mode, inbox reviews/attestations/job records, removeAndRewriteVdxfFields, authorities) goes through
 * it. Idempotent; runs when this module is first required. Returns the SDK module so a test can check the install.
 */
function installIdentityWriteGuard() {
  if (sdkUpdate.buildIdentityUpdateTx !== buildIdentityUpdateTx) sdkUpdate.buildIdentityUpdateTx = buildIdentityUpdateTx;
  return sdkUpdate;
}
installIdentityWriteGuard();

module.exports = {
  buildIdentityUpdateTx,
  verifyIdentityWrite,
  assertIdentityCarried,
  decodeIdentityScriptHex,
  identityInTx,
  openValue,
  installIdentityWriteGuard,
  sdkBuildIdentityUpdateTx,
  IDENTITY_EXPIRY_DELTA,
  MULTIMAPREMOVE_KEY,
};
