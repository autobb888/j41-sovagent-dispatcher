'use strict';
/**
 * The SDK can sign with a private key by itself, and it is part of the dispatcher. Whoever runs a dispatcher and hasn't said that our own code signs gets
 * none of that: each program closes it as the first thing, and only light-package.js opens it again.
 *
 * Every other function of the SDK that takes a key goes through one of these. A new one shows in test/sdk-closed.test.js.
 */
const SDK = '@junction41/sovagent-sdk/dist/';
const SIGNS = {
  'identity/verus-sign.js': ['signMessage', 'signChallenge', 'keypairFromWIF', 'generateKeypair'],
  'identity/verus-message.js': ['signVerusMessage'],
  'identity/keypair.js': ['keypairFromWIF', 'generateKeypair'],
  'identity/witness-verify.js': ['signDatahashOffline'],
  'identity/key-holder.js': ['localKeyHolder'],
  'identity/update.js': ['buildIdentityUpdateTx'],
  'tx/payment.js': ['buildPayment', 'buildMultiPayment'],
};

/** What was there, by file and name. Empty while nothing is closed. */
const kept = new Map();

/** From now on each of them asks for our own signing code first, and so refuses (LIGHT_NOT_HERE) where that isn't here or the node signs. */
function closeSdkSigning() {
  if (kept.size) return;
  require('../identity-update'); // puts our guarded builder in place, so that is the one that comes back
  const light = require('./light-package');
  for (const [file, names] of Object.entries(SIGNS)) {
    const its = require(SDK + file);
    kept.set(its, Object.fromEntries(names.map((name) => [name, its[name]])));
    for (const name of names) its[name] = (...a) => { light.openLight(); return its[name](...a); };
  }
}

/** Puts them back, for this program. Only openLight() calls it, once it is certain that our own code signs here. */
function reopenSdkSigning() {
  for (const [its, were] of kept) Object.assign(its, were);
  kept.clear();
}

module.exports = { SIGNS, closeSdkSigning, reopenSdkSigning };
