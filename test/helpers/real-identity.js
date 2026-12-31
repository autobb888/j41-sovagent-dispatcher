'use strict';
/**
 * A real identity for identity-write tests: a key generated here (never stored or logged), its R-address as the only
 * primary, and the identity output script (prevOutput.scriptHex) serialized from the same JSON, so the dispatcher's
 * guarded builder can build, sign and decode. Optionally a private (Sapling) address, random, belonging to no one.
 */
const crypto = require('node:crypto');
const utxolib = require('@bitgo/utxo-lib');
const prim = require('verus-typescript-primitives');
require('../../src/signer/light-package'); // who signs the writes that src/identity-update.js builds
const { SaplingPaymentAddress } = require('verus-typescript-primitives/dist/pbaas/SaplingPaymentAddress.js');

const PARENT = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const NET = utxolib.networks.verustest;

function testKey() {
  const kp = utxolib.ECPair.makeRandom({ network: NET });
  return { wif: kp.toWIF(), address: kp.getAddress() };
}

function randomZAddress() {
  const z = new SaplingPaymentAddress();
  z.fromBuffer(crypto.randomBytes(43));
  return z.toAddressString();
}

const scriptOf = (identity) => prim.IdentityScript.fromIdentity(prim.Identity.fromJson(identity)).toBuffer().toString('hex');

/** getIdentityRaw's `data` for an identity with this contentmultimap, primary = key.address. */
function realIdentityData(contentmultimap, key, { name = 'tester', privateaddress, blockHeight = 100, parent = PARENT } = {}) {
  const identity = {
    version: 3, flags: 0, minimumsignatures: 1, primaryaddresses: [key.address], parent, name, contentmap: {},
    contentmultimap, revocationauthority: PARENT, recoveryauthority: PARENT, systemid: PARENT, timelock: 0,
  };
  if (privateaddress) identity.privateaddress = privateaddress;
  return { identity, txid: '11'.repeat(32), blockHeight, prevOutput: { txid: '11'.repeat(32), vout: 0, scriptHex: scriptOf(identity), value: 0 } };
}

/** `data` with something else in its identity, for a builder that does wrong: the SDK's own starts from the output, whatever the JSON beside it says. */
function altered(data, change) {
  const spent = new prim.IdentityScript();
  spent.fromBuffer(Buffer.from(data.prevOutput.scriptHex, 'hex'));
  const identity = spent.getIdentity().toJson();
  change(identity);
  return { ...data, identity, prevOutput: { ...data.prevOutput, scriptHex: scriptOf(identity) } };
}

/** The identity (toJson form) in output 0 of a signed tx hex. */
function identityOfTx(hex) {
  const tx = utxolib.Transaction.fromHex(hex, NET);
  const s = new prim.IdentityScript();
  s.fromBuffer(tx.outs[0].script);
  return s.getIdentity().toJson();
}

const utxosFor = (key) => ({ utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 5_000_000, address: key.address }] });

module.exports = { testKey, randomZAddress, realIdentityData, altered, identityOfTx, utxosFor, PARENT };
