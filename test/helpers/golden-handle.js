'use strict';
/** Checks a key handle against every stored signature that one can make: test/fixtures/{signing,sdk-signing}-goldens.json. */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const utxolib = require('@bitgo/utxo-lib');
const g = require('./signing-goldens');

/**
 * `keyFor(network)` gives a handle of the golden key. The SDK's identity updates are left out: they are made from an output
 * that belongs to another key, which our builder refuses. Ours are in the other file.
 */
async function assertHandleGives(keyFor) {
  const sent = ({ rawhex }, network = 'verustest') => [rawhex, utxolib.Transaction.fromHex(rawhex, utxolib.networks[network]).getId()];
  const [ours, sdk] = [g.readGoldens(), g.readSdkGoldens()];
  const key = keyFor('verustest');
  assert.equal(key.address, g.GOLDEN_ADDRESS);
  for (const { kind, text, signature } of [...sdk.texts, ...ours.texts]) assert.equal(await key.signMessage(text), signature, kind);
  for (const { network, signature, ...b } of sdk.bound) assert.equal(await keyFor(network).signDatahash(b), signature, `bound to ${b.blockHeight} on ${network}`);
  for (const { kind, args, text, signature } of ours.bound) {
    const datahashHex = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    assert.equal(await key.signDatahash({ signerIAddress: args.seller, datahashHex, blockHeight: args.blockHeight }), signature, kind);
  }
  const permit = (k, p) => k.permit({ by: 'typed', purpose: p.outputs ? 'hire' : 'refund', outputs: p.outputs ?? [{ address: p.toAddress, amount: p.amount }] });
  for (const { kind, params: { network, ...params }, rawhex, txid } of sdk.transactions) {
    const paying = keyFor(network);
    permit(paying, params);
    const built = await paying[kind.startsWith('multi') ? 'buildMultiPayment' : 'buildPayment'](params);
    assert.deepEqual(sent(built, network), [rawhex, txid], kind);
  }
  for (const { kind, params, rawhex, txid } of ours.payments) {
    permit(key, params);
    assert.deepEqual(sent(await key.buildPayment(params)), [rawhex, txid], kind);
  }
  for (const { kind, args, rawhex } of ours.identities) {
    const { network, ...params } = g.identityParams(args);
    assert.equal(await keyFor(network).buildIdentityUpdate(params), rawhex, kind);
  }
}

module.exports = { assertHandleGives };
