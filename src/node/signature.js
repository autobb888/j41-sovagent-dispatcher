'use strict';
/**
 * A VerusID's signature over a file, checked here, without a node: Verus' `signmessage` with a hash, kind 1 (VERSION_VERUSID).
 *
 * base64 of: 1 | height (4 bytes) | how many | for each its length (65) and a signature that gives the key back.
 * Signed is sha256("Verus signed data:\n" ‖ chain ‖ height ‖ VerusID ‖ sha256 of the file).
 */
const crypto = require('node:crypto');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { fromBase58Check } = require('../verus-primitives');
const refuse = require('./refuse');

const WORDS = Buffer.from('Verus signed data:\n');
const PREFIX = Buffer.concat([Buffer.from([WORDS.length]), WORDS]);
const SIG_BYTES = 65;
const MAX_KEYS = 25;
const HASH = /^[0-9a-f]{64}$/;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hash160 = (b) => crypto.createHash('ripemd160').update(sha256(b)).digest();
const idOf = (address) => Buffer.from(fromBase58Check(address).hash);
const no = (why) => refuse('NODE_SIGNATURE', `The signature isn't good: ${why}.`);

/** {height, sigs}. Nothing may follow, and nothing may be missing. */
function readSignature(text) {
  const b = typeof text === 'string' ? Buffer.from(text, 'base64') : Buffer.alloc(0);
  const count = b[5];
  if (b.length < 6 || b[0] !== 1 || count < 1 || count > MAX_KEYS || b.length !== 6 + count * (1 + SIG_BYTES)) throw no('it can\'t be read');
  const sigs = [];
  for (let at = 6; at < b.length; at += 1 + SIG_BYTES) {
    if (b[at] !== SIG_BYTES) throw no('it can\'t be read');
    sigs.push(b.subarray(at + 1, at + 1 + SIG_BYTES));
  }
  return { height: b.readUInt32LE(1), sigs };
}

function signedDigest({ hash, height, signer }) {
  const h = Buffer.alloc(4);
  h.writeUInt32LE(height);
  return sha256(Buffer.concat([PREFIX, idOf(signer.chain), h, idOf(signer.identity), Buffer.from(hash, 'hex')]));
}

function keyBehind(sig, digest) {
  try {
    const key = secp256k1.Signature.fromCompact(sig.subarray(1)).addRecoveryBit((sig[0] - 27) & 3).recoverPublicKey(digest);
    return hash160(key.toRawBytes(true)).toString('hex');
  } catch { return null; }
}

/** `hash`: the sha256 of the file, as we counted it ourselves. Returns {height}: when it was signed. Throws NODE_SIGNATURE. */
function checkSignature({ hash, signature, signer }) {
  if (!HASH.test(hash)) throw no('the file has no hash');
  const { height, sigs } = readSignature(signature);
  const digest = signedDigest({ hash, height, signer });
  const known = new Set(signer.keys.map((a) => idOf(a).toString('hex')));
  const by = new Set(sigs.map((s) => keyBehind(s, digest)));
  if ([...by].some((k) => !known.has(k)) || by.size < signer.minSigs) throw no(`it isn't one of ${signer.name}`);
  return { height };
}

module.exports = { checkSignature, readSignature, signedDigest };
