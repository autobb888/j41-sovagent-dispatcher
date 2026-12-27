'use strict';
/** The signature of a whole VerusID, by as many of its keys as are given: as a node makes one with signmessage, or as a phone does (`dp1:`, signdata). */
const { createHash } = require('node:crypto');
const { ECPair, IdentitySignature, networks } = require('@bitgo/utxo-lib');
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');

const NETWORK = 'verustest';
const CHAIN = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const HEIGHT = 5000;
const SHA256 = 5;

function wholeSignature({ keys, iAddress, text, by = 'node' }) {
  const all = new IdentitySignature(networks[NETWORK], by === 'phone' ? 2 : 1, SHA256, HEIGHT, [], CHAIN, iAddress);
  for (const { wif } of keys) {
    if (by === 'phone') {
      const one = new IdentitySignature(networks[NETWORK]);
      const datahashHex = createHash('sha256').update(text, 'utf8').digest('hex');
      one.fromBuffer(Buffer.from(signDatahashOffline({ wif, signerIAddress: iAddress, datahashHex, blockHeight: HEIGHT, network: NETWORK }), 'base64'), 0, CHAIN, iAddress);
      all.signatures.push(...one.signatures);
    } else all.signMessageOffline(text, ECPair.fromWIF(wif, networks[NETWORK]));
  }
  // Its own toBuffer has room for one signature only.
  const height = Buffer.alloc(4);
  height.writeUInt32LE(HEIGHT);
  const head = by === 'phone' ? [2, SHA256] : [1];
  const bytes = Buffer.concat([Buffer.from(head), height, Buffer.from([all.signatures.length]), ...all.signatures.flatMap((s) => [Buffer.from([s.length]), s])]);
  return `${by === 'phone' ? 'dp1:' : ''}${bytes.toString('base64')}`;
}

module.exports = { wholeSignature };
