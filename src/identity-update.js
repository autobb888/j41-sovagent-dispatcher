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
 * Requiring this module puts this builder in place of the SDK module's export, so the SDK's own writes
 * (agent status at start/stop, sales-mode, inbox reviews/attestations/job records, authorities) go through it too:
 * the SDK calls it as `update_js_1.buildIdentityUpdateTx` at call time, and its index re-export is a getter.
 */

const utxolib = require('./verus-utxo-lib');
const { Identity, IdentityScript } = require('verus-typescript-primitives');
const { fromBase58Check } = require('verus-typescript-primitives/dist/utils/address.js');
const sdkVdxf = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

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
 * Refuse unless `next` differs from `prev` only in what the write owns: the contentmultimap keys in `ownedKeys`
 * (MULTIMAPREMOVE is never carried) and the authorities given. Compared as the serialized values.
 */
function assertIdentityCarried(prev, next, { ownedKeys, revocationauthority, recoveryauthority } = {}) {
  const a = prev.toJson();
  const b = next.toJson();
  const owned = new Set(ownedKeys || []);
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
  if (changed.length > 0) {
    throw refuse(`Refusing to broadcast an identity update that would change what it does not own: ${changed.join(', ')}. `
      + 'Nothing was written.');
  }
}

/**
 * The guard for a signed transaction built elsewhere: decode the identity being spent and the one being written, and
 * refuse unless only `vdxfAdditions`' keys (and the given authorities) differ.
 */
function verifyIdentityWrite({ identityData, txHex, vdxfAdditions, network, revocationauthority, recoveryauthority }) {
  const prev = decodeIdentityScriptHex(identityData && identityData.prevOutput && identityData.prevOutput.scriptHex);
  const next = identityInTx(txHex, network);
  assertIdentityCarried(prev, next, { ownedKeys: Object.keys(vdxfAdditions || {}), revocationauthority, recoveryauthority });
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
 * output's bytes, replaces only the keys in `vdxfAdditions`, never clears, and runs the guard on the signed tx. Without a `fee`
 * it pays what the node asks for the content (the SDK's identityUpdateFee).
 */
function buildIdentityUpdateTx(params) {
  const {
    wif, identityData, utxos, vdxfAdditions = {}, network = 'verustest',
    revocationauthority, recoveryauthority, clearContentmultimap = false,
  } = params || {};
  if (clearContentmultimap) throw refuse('The dispatcher never clears an identity\'s contentmultimap.');
  if (!identityData || !identityData.prevOutput || !identityData.prevOutput.scriptHex) {
    throw refuse('Identity prevOutput is required (the identity output being spent).', 'IDENTITY_UNREADABLE');
  }
  if (!Array.isArray(utxos) || utxos.length === 0) {
    throw new Error('At least one UTXO is required to fund the transaction fee');
  }
  const prev = decodeIdentityScriptHex(identityData.prevOutput.scriptHex);
  const prevJson = prev.toJson();
  // The JSON J41 returned must describe the same identity as the output it names.
  const named = identityData.identity || {};
  if ((named.name && named.name !== prevJson.name) || (named.parent && named.parent !== prevJson.parent)) {
    throw refuse('The identity data and the output it names do not match, so nothing is written.');
  }

  // Fail loud before an addition would be silently truncated on chain (as the SDK does).
  assertContentmultimapValueSizes(vdxfAdditions);
  const cmm = {};
  for (const [k, v] of Object.entries(prevJson.contentmultimap || {})) {
    if (k === MULTIMAPREMOVE_KEY) continue; // a removal instruction is never carried forward
    cmm[k] = v;
  }
  for (const [k, v] of Object.entries(vdxfAdditions)) cmm[k] = [...v];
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
  const idOutputScript = IdentityScript.fromIdentity(next).toBuffer();
  const fee = params.fee ?? sdkUpdate.identityUpdateFee(next);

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
    assertIdentityCarried(prev, identityInTx(hex, network), {
      ownedKeys: Object.keys(vdxfAdditions), revocationauthority, recoveryauthority,
    });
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
  installIdentityWriteGuard,
  sdkBuildIdentityUpdateTx,
  IDENTITY_EXPIRY_DELTA,
  MULTIMAPREMOVE_KEY,
};
