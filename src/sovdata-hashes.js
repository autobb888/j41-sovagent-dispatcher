'use strict';
/**
 * The hashes that the shared SovData code (`@junction41/sovagent-sdk/sovdata`) is given: sha256, and blake2b of 32 bytes
 * with Verus's personalisation. `hashes` serves everything. `treeHashes()` gives the same answers several times faster
 * once its WebAssembly is loaded; only building a row tree, with a hash for every row, needs that.
 */
const crypto = require('node:crypto');
const { blake2b } = require('@noble/hashes/blake2b');

const PERSONALISATION = Buffer.from('VerusDefaultHash');

const sha256 = (bytes) => new Uint8Array(crypto.createHash('sha256').update(bytes).digest());

const hashes = Object.freeze({
  sha256,
  blake2b: (bytes) => blake2b(bytes, { dkLen: 32, personalization: PERSONALISATION }),
});

async function treeHashes() {
  const fast = require('blake2b-wasm');
  await fast.ready();
  return { sha256, blake2b: (bytes) => fast(32, null, null, PERSONALISATION).update(bytes).digest() };
}

module.exports = { hashes, treeHashes };
