'use strict';
const { verifyIdentitySig } = require('../../src/access-contract-keycheck');

/** Is this text signed with the key of `address`, for the identity `by`? */
function checkSignedBy({ by, address, text, signature, network = 'verustest' }) {
  try {
    return verifyIdentitySig({ primaryaddresses: [address], minimumsignatures: 1, atHeight: 5000, height: 100, revoked: false }, text, signature, 'signmessage', { signerIAddress: by, network });
  } catch { return false; }
}

module.exports = { checkSignedBy };
