'use strict';
/** The second half of check-package.js: works only with what lies in the installed package, `node check-package-inside.js <package>`. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const at = path.resolve(process.argv[2]);
const from = createRequire(path.join(at, 'package.json'));

// Everything that src/ names can be found.
const missing = [];
for (const f of fs.readdirSync(path.join(at, 'src'), { recursive: true }).filter((n) => n.endsWith('.js'))) {
  const file = path.join(at, 'src', f);
  const its = createRequire(file);
  for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/^[^/*\n]*\brequire\(['"]([^'"$]+)['"]\)/gm)) {
    try { its.resolve(name); } catch { missing.push(`src/${f}: ${name}`); }
  }
}
assert.deepEqual(missing, [], 'packages or files that an installation does not have');

// An identity update can be built and signed, on both networks, and pays what a node asks.
const { buildIdentityUpdateTx } = from('./src/identity-update.js');
assert.equal(from('@junction41/sovagent-sdk/dist/identity/update.js').buildIdentityUpdateTx, buildIdentityUpdateTx, "the SDK's own writes go through the dispatcher's builder");
const utxolib = from('./src/verus-utxo-lib.js');
const { Identity, IdentityScript } = from('verus-typescript-primitives');
const parent = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const review = 'iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c';
for (const network of ['verus', 'verustest']) {
  const net = utxolib.networks[network];
  const key = utxolib.ECPair.makeRandom({ network: net });
  const address = key.getAddress();
  const identity = {
    version: 3, flags: 0, minimumsignatures: 1, primaryaddresses: [address], parent, name: 'check', contentmap: {}, contentmultimap: {},
    revocationauthority: parent, recoveryauthority: parent, systemid: parent, timelock: 0,
  };
  const scriptHex = IdentityScript.fromIdentity(Identity.fromJson(identity)).toBuffer().toString('hex');
  const hex = buildIdentityUpdateTx({
    wif: key.toWIF(), network, vdxfAdditions: { [review]: ['ab'.repeat(1250)] },
    identityData: { identity, txid: '11'.repeat(32), blockHeight: 100, prevOutput: { txid: '11'.repeat(32), vout: 0, scriptHex, value: 0 } },
    utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 1_000_000, address }],
  });
  const tx = utxolib.Transaction.fromHex(hex, net);
  const written = new IdentityScript();
  written.fromBuffer(tx.outs[0].script);
  assert.deepEqual(Object.keys(written.getIdentity().toJson().contentmultimap), [review]);
  assert.equal(1_000_000 - tx.outs[1].value, 100_000, 'about 1,280 bytes of content cost 0.0010');
  assert.ok(tx.ins.every((i) => i.script.length > 0), 'every input is signed');
  assert.ok(from('./src/shield-live.js').outputScriptFor(address, network), 'the script of a shielded payment');
}
from('./src/sapling-sign.js');
console.log('writes on an identity: built and signed, on both networks');
