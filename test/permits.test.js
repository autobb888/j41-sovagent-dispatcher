'use strict';
/** A payment needs a permit: for these receivers and these amounts, once. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeypair } = require('../src/keygen');
const { keyOf } = require('./helpers/key-of');
const { withoutComments } = require('./helpers/without-comments');

const NET = 'verustest';
const own = generateKeypair(NET);
const [alice, bob] = [generateKeypair(NET).address, generateKeypair(NET).address];
const I = 'i3sFLdgQdcSonsXzhaZBmd6TCktZaaQTk9';
const key = () => keyOf({ wif: own.wif, iAddress: I, network: NET });
const coins = [{ txid: '11'.repeat(32), vout: 0, satoshis: 10e8, address: own.address }];
const pay = (k, outputs, more = {}) => k.buildMultiPayment({ outputs, utxos: coins, expiryHeight: 100, ...more });
const payOne = (k, toAddress, more = {}) => k.buildPayment({ toAddress, amount: 1, utxos: coins, expiryHeight: 100, ...more });
const NONE = { code: 'NO_PERMIT' };

test('without a permit nothing is built, by any of the two builders', async () => {
  const k = key();
  await assert.rejects(pay(k, [{ address: alice, amount: 1 }]), NONE);
  await assert.rejects(payOne(k, alice), NONE);
  await assert.rejects(pay(k, [{ address: own.address, amount: 1 }, { address: alice, amount: 1 }]), NONE, 'one of the receivers is somebody else');
  await assert.rejects(pay(k, []), NONE);
});

test('a permit is for one payment, and holds for both builders', async () => {
  const k = key();
  const both = [{ address: alice, amount: 1 }, { address: bob, amount: 0.05 }];
  k.permit({ by: 'typed', purpose: 'hire', outputs: both });
  assert.match((await pay(k, both)).rawhex, /^[0-9a-f]+$/);
  await assert.rejects(pay(k, both), NONE, 'a second time');
  k.permit({ by: 'gate', purpose: 'refund', outputs: [{ address: alice, amount: 1 }] });
  assert.ok((await payOne(k, alice)).rawhex);
  await assert.rejects(payOne(k, alice), NONE);
});

test('another amount, another receiver, one more receiver, or change for somebody else: nothing is built, and the permit is still there', async () => {
  const k = key();
  const outputs = [{ address: alice, amount: 1 }];
  k.permit({ by: 'gate', purpose: 'hire', outputs });
  for (const [change, back] of [
    [() => { outputs[0].amount = 1.00000001; }, () => { outputs[0].amount = 1; }], [() => { outputs[0].address = bob; }, () => { outputs[0].address = alice; }],
    [() => { outputs.push({ address: bob, amount: 1 }); }, () => { outputs.pop(); }],
  ]) {
    change();
    await assert.rejects(pay(k, outputs), NONE, 'the list was changed after the yes');
    await assert.rejects(pay(k, structuredClone(outputs)), NONE);
    back();
  }
  await assert.rejects(pay(k, outputs, { changeAddress: bob }), NONE);
  assert.ok((await pay(k, outputs, { changeAddress: own.address })).rawhex);
});

test('its own two addresses need none', async () => {
  const k = key();
  assert.ok((await payOne(k, own.address)).rawhex);
  assert.ok((await payOne(k, I, { changeAddress: I })).rawhex);
});

test('one that couldn\'t be built leaves its permit, and one that was taken back is gone', async () => {
  const k = key();
  const outputs = [{ address: alice, amount: 20 }];
  const back = k.permit({ by: 'typed', purpose: 'hire', outputs });
  await assert.rejects(pay(k, outputs), (e) => e.code !== 'NO_PERMIT');
  assert.ok((await pay(k, outputs, { utxos: [{ ...coins[0], satoshis: 30e8 }] })).rawhex);
  back();
  const one = [{ address: alice, amount: 1 }];
  k.permit({ by: 'typed', purpose: 'hire', outputs: one })();
  await assert.rejects(pay(k, one), NONE);
  assert.throws(() => k.permit({ by: 'me', purpose: 'hire', outputs: one }));
  assert.throws(() => k.permit({ by: 'gate', outputs: one }), /what the payment is for/);
  assert.throws(() => k.permit({ by: 'gate', purpose: 'gift', outputs: one }), /what the payment is for/);
  assert.throws(() => k.permit({ by: 'gate', purpose: 'hire', outputs: [] }));
});

test('without a last block nothing is signed, by any of the two builders, and the permit can be used again', async (t) => {
  const payment = require('@junction41/sovagent-sdk/dist/tx/payment.js');
  const built = ['buildPayment', 'buildMultiPayment'].map((name) => t.mock.method(payment, name));
  const NO_LAST_BLOCK = { code: 'PAYMENT_NO_LAST_BLOCK', retryable: true, message: /nothing was signed/ };
  const k = key();
  const outputs = [{ address: alice, amount: 1 }];
  k.permit({ by: 'typed', purpose: 'hire', outputs });
  k.permit({ by: 'gate', purpose: 'refund', outputs: [{ address: alice, amount: 1 }] });
  for (const expiryHeight of [undefined, null, 0, -1, 100.5, NaN, '100']) {
    await assert.rejects(pay(k, outputs, { expiryHeight }), NO_LAST_BLOCK, String(expiryHeight));
    await assert.rejects(payOne(k, alice, { expiryHeight }), NO_LAST_BLOCK, String(expiryHeight));
    await assert.rejects(payOne(k, own.address, { expiryHeight }), NO_LAST_BLOCK, `${expiryHeight}, to itself`);
  }
  assert.deepEqual(built.map((m) => m.mock.callCount()), [0, 0]);
  assert.equal((await pay(k, outputs)).expiryHeight, 100);
  assert.equal((await payOne(k, alice)).expiryHeight, 100);
  await assert.rejects(pay(k, outputs, { expiryHeight: undefined }), NONE, 'without a permit that is said first');
  await assert.rejects(payOne(k, alice, { expiryHeight: undefined }), NONE);
});

test('each key has its own permits', async () => {
  const [a, b] = [key(), key()];
  const outputs = [{ address: alice, amount: 1 }];
  a.permit({ by: 'gate', purpose: 'hire', outputs });
  await assert.rejects(pay(b, outputs), NONE);
});

test('two payments for different things to the same receivers and of the same amounts never stand in for each other', async () => {
  const k = key();
  const [hire, order] = [0, 1].map(() => [{ address: alice, amount: 1 }]);
  k.permit({ by: 'typed', purpose: 'hire', outputs: hire });
  await assert.rejects(pay(k, order), NONE, 'nobody said yes to the order');
  await assert.rejects(payOne(k, alice), NONE, 'nor to a refund');
  const back = k.permit({ by: 'gate', purpose: 'order', outputs: order });
  assert.ok((await pay(k, hire)).rawhex);
  await assert.rejects(pay(k, hire), NONE);
  back();
  await assert.rejects(pay(k, order), NONE);
  k.permit({ by: 'gate', purpose: 'refund', outputs: [{ address: alice, amount: 1 }] });
  await assert.rejects(pay(k, order), NONE);
  assert.ok((await payOne(k, alice)).rawhex);
});

test('every place in this program that pays notes a permit first, and a new one is seen here', () => {
  const src = path.join(__dirname, '..', 'src');
  const [found, purposes] = [{}, {}];
  for (const file of fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js') && f !== path.join('signer', 'light.js'))) {
    const text = withoutComments(fs.readFileSync(path.join(src, file), 'utf8'));
    const pays = (text.match(/\b(?:agent\.(?:sendMultiPayment|sendCurrency)|key\.(?:buildPayment|buildMultiPayment)|proveHireSpend)\((?!\{\s*seedHex,)/g) || []).length;
    const permits = (text.match(/\bpermitFor\(agent, |\bkey\.permit(?:\?\.)?\(/g) || []).length;
    if (pays) found[file] = [pays, permits];
    const says = [...text.matchAll(/\bpurpose: '(\w+)', outputs/g)].map((m) => m[1]);
    if (says.length) purposes[file] = says;
  }
  assert.deepEqual(found, {
    [path.join('buy', 'hire-run.js')]: [1, 2], // a person's yes, and the gate's
    [path.join('buy', 'pay-run.js')]: [2, 3], // a job, and an order of data (dataset-sale-pay.js says which)
    'buyer-extend.js': [1, 1],
    'buyer-reactivate.js': [1, 1],
    'buyer-rework.js': [1, 1],
    [path.join('buying', 'empty.js')]: [1, 1], // what is left of a buyer, to its owner
    'cli.js': [3, 3], // a refund, a contract, and a payment from the private address
    'fee-tank.js': [1, 0], // to the key's own address
    [path.join('hosting', 'owner.js')]: [1, 1], // money back for a hire of a sovagent that a host runs, by its owner
    [path.join('hosting', 'pass-on.js')]: [1, 1], // what landed at a guest, to its owner
    'wallet.js': [1, 1],
  }, 'a payment without permitFor (src/signer/permits.js) is refused by the key');
  assert.deepEqual(purposes, {
    [path.join('buy', 'hire-run.js')]: ['hire', 'hire'], [path.join('buy', 'pay-run.js')]: ['hire', 'hire'], 'buyer-extend.js': ['hire'], 'buyer-reactivate.js': ['hire'], 'buyer-rework.js': ['hire'],
    'cli.js': ['hire', 'refund', 'contract'], 'dataset-sale-pay.js': ['order'], 'wallet.js': ['own'],
    [path.join('buying', 'empty.js')]: ['own'], [path.join('hosting', 'owner.js')]: ['refund'], [path.join('hosting', 'pass-on.js')]: ['owner'],
  }, 'each says what it is for');
});
