'use strict';
/** Releases of our own for the tests of src/node: signed by keys of the test, with a small script in the place of the daemon. */
const crypto = require('node:crypto');
const bs58check = require('bs58check');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { signedDigest } = require('../../src/node/signature');
const { targz } = require('./node-archives');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const keyOf = (n) => {
  const priv = sha256(`key ${n}`);
  const id = crypto.createHash('ripemd160').update(sha256(secp256k1.getPublicKey(priv, true))).digest();
  return { priv, address: bs58check.encode(Buffer.concat([Buffer.from([60]), id])) };
};

/** A signature by `keys` over a file's hash, as Verus' signmessage makes one. */
function sign(hash, keys, signer, height) {
  const digest = signedDigest({ hash, height, signer });
  const head = Buffer.alloc(6);
  head[0] = 1; head.writeUInt32LE(height, 1); head[5] = keys.length;
  return Buffer.concat([head, ...keys.map((k) => {
    const s = secp256k1.sign(digest, k.priv);
    return Buffer.concat([Buffer.from([65, 31 + s.recovery]), s.toCompactRawBytes()]);
  })]).toString('base64');
}

const KEY = keyOf('verus');
const STRANGER = keyOf('stranger');
const SIGNER = { name: 'Test Releases@', identity: 'iDgthkrZ1BeF7rKRrPRYoPVe1UCvu8fioi', chain: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV', keys: [KEY.address], minSigs: 1, minHeight: 1000 };

/** Prints the version when it is asked for, as verusd does, and otherwise does `run`. */
const daemon = (version, run = 'exit 0') => `#!/bin/sh\nif [ "$1" = "-version" ]; then echo "Verus Daemon version ${version}"; exit 0; fi\n${run}\n`;

/** The archive as it stands on GitHub. */
async function release({ version = '1.3.0-3', height = 1000, key = KEY, signer = SIGNER, verusd = daemon(version) } = {}) {
  const inner = await targz([['verus-cli/', null], ['verus-cli/verus', 'x'], ['verus-cli/verusd', verusd]]);
  const hash = sha256(inner).toString('hex');
  const name = `Verus-CLI-Linux-v${version}-x86_64.tar.gz`;
  return targz([[name, inner], [`${name}.signature.txt`, JSON.stringify({ hash, signature: sign(hash, [key], signer, height), signer: signer.name })]]);
}

module.exports = { keyOf, sign, release, daemon, SIGNER, KEY, STRANGER, sha256 };
