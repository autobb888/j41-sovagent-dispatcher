'use strict';
/**
 * A message of a sealed hire made by hand, with the right keys of one side: for what an honest program never sends. Its proof holds. The
 * keys come out of that side's own folder.
 */
const crypto = require('node:crypto');
const path = require('node:path');
const { hireFrameHash, jobKeys } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { sealText } = require('@junction41/sovagent-sdk/dist/sealed-hire/packet.js');
const { hkdf32 } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/primitives.js');
const F = require('@junction41/sovagent-sdk/dist/sealed-hire/format/frame.js');
const { lp, utf8 } = require('@junction41/sovagent-sdk/dist/sealed-hire/format/bytes.js');
const { ed25519 } = require('@noble/curves/ed25519');
const keystore = require('../../src/keystore');
const { createFolders } = require('../../src/sealed-hires/folder');
const { bytes, text64 } = require('../../src/sealed-hires/hire');

/**
 * @param {object} o
 * @param {string} o.root - of the scene
 * @param {string} o.ref - the hire
 * @param {'buyer'|'seller'} o.from - whose message it is; its folder is `root/<from>`
 * @param {string} o.text
 * @param {boolean} [o.isUnreadable] - the proof is good, and nobody can open what is sealed
 * @returns {{frame: string, hash: string, line: {frame: string, kf: string, content: string}}} `line`: as that side can show it in a dispute
 */
function byHand({ root, ref, from, text, isUnreadable = false, now = Date.now, ...more }) {
  const { kHire, s, signSecret } = createFolders({ agentDir: path.join(root, from), keystore, now }).open(ref).facts();
  const keys = jobKeys(bytes(kHire), bytes(s), ref);
  const kf = new Uint8Array(crypto.randomBytes(32));
  const nonce = new Uint8Array(crypto.randomBytes(24));
  const header = { jobRef: ref, sender: from, device: 'handmade0000', seq: 0, lastSeen: [], prev: ref, commit: F.frameCommit(kf, utf8(text)), kind: 'chat', ts: Math.floor(now() / 1000), ...more };
  const key = hkdf32('j41/v2/msg', from === 'buyer' ? keys.b2s : keys.s2b, lp(F.frameHeaderBytes(header)));
  const ct = isUnreadable ? new Uint8Array(crypto.randomBytes(272)) : sealText(key, nonce, kf, utf8(text), F.frameHeaderBytes(header));
  const frame = F.encodeHireFrame({ header, nonce, ct, sig: ed25519.sign(F.frameDigest(header, nonce, ct), bytes(signSecret)) });
  return { frame, hash: hireFrameHash(frame), line: { frame, kf: text64(kf), content: text } };
}

module.exports = { byHand };
