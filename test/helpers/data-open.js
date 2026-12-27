'use strict';
/** Buyers who open bought data, with real keys and real signatures. `by` names a key: the same name is the same key within one test file. */
const { createHash } = require('node:crypto');
const { address } = require('@bitgo/utxo-lib');
const { signVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { buildDataOpenMessage } = require('@junction41/sovagent-sdk/dist/signing/program-messages.js');
const { testKey } = require('./real-identity');

const known = new Map();
const keyNamed = (name) => { if (!known.has(name)) known.set(name, testKey()); return known.get(name); };
/** The i-address of a buyer who is called this. */
const idOf = (name) => address.toBase58Check(createHash('ripemd160').update(name.toLowerCase()).digest(), 102);

/** What the keys of `buyer` are now, as the door is given them. `keys`: the names of its keys. */
const keysOf = (buyer, keys, more = {}) => ({ iaddress: idOf(buyer), primaryAddresses: keys.map((k) => keyNamed(k).address), minimumSignatures: 1, readAt: Math.floor(Date.now() / 1000), ...more });

/** The open as a dispatcher of today sends it: signed with the one key that it has. */
function openAs(buyer, by, jobId, timestamp = Math.floor(Date.now() / 1000)) {
  const key = keyNamed(by);
  return { jobId, timestamp, address: key.address, buyer, signature: signVerusMessage(key.wif, buildDataOpenMessage({ jobId, timestamp, buyer })) };
}

module.exports = { idOf, keyNamed, keysOf, openAs };
