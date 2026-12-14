'use strict';
/**
 * Owner round (1F): the one Ed25519 check for contract texts (checkpoints and their countersignatures), the same on
 * both sides: @noble/curves 1.9.7 with zip215: false (RFC 8032 encodings, S below the group order, no small-order
 * public key). The backend verifies with the same call (its src/contracts/ed25519.ts) and receipt frames are checked
 * by the SDK's verifyFrank with the same option; test/fixtures/contract-ed25519-vectors.json pins both sides to the
 * same verdicts. noble's own default (zip215: true) takes an identity public key's "signature" over any text.
 */
const { ed25519 } = require('@noble/curves/ed25519');

function verifyEd25519(signature, message, publicKey) {
  try {
    if (!(signature instanceof Uint8Array) || !(publicKey instanceof Uint8Array)) return false;
    if (signature.length !== 64 || publicKey.length !== 32) return false;
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

module.exports = { verifyEd25519 };
