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
const NONE = { code: 'NO_PERMIT' };

test('without a permit nothing is built, by any of the two builders', async () => {
  const k = key();
  await assert.rejects(pay(k, [{ address: alice, amount: 1 }]), NONE);
  await assert.rejects(k.buildPayment({ toAddress: alice, amount: 1, utxos: coins }), NONE);
  await assert.rejects(pay(k, [{ address: own.address, amount: 1 }, { address: alice, amount: 1 }]), NONE, 'one of the receivers is somebody else');
  await assert.rejects(pay(k, []), NONE);
});

test('a permit is for one payment, and holds for both builders', async () => {
  const k = key();
  k.permit({ by: 'typed', outputs: [{ address: alice, amount: 1 }, { address: bob, amount: 0.05 }] });
  assert.match((await pay(k, [{ address: bob, amount: 0.05 }, { address: alice, amount: 1 }])).rawhex, /^[0-9a-f]+$/);
  await assert.rejects(pay(k, [{ address: alice, amount: 1 }, { address: bob, amount: 0.05 }]), NONE, 'a second time');
  k.permit({ by: 'gate', outputs: [{ address: alice, amount: 1 }] });
  assert.ok((await k.buildPayment({ toAddress: alice, amount: 1, utxos: coins })).rawhex);
  await assert.rejects(k.buildPayment({ toAddress: alice, amount: 1, utxos: coins }), NONE);
});

test('another amount, another receiver, one more receiver, or change for somebody else: nothing is built, and the permit is still there', async () => {
  const k = key();
  k.permit({ by: 'gate', outputs: [{ address: alice, amount: 1 }] });
  await assert.rejects(pay(k, [{ address: alice, amount: 1.00000001 }]), NONE);
  await assert.rejects(pay(k, [{ address: bob, amount: 1 }]), NONE);
  await assert.rejects(pay(k, [{ address: alice, amount: 1 }, { address: bob, amount: 1 }]), NONE);
  await assert.rejects(pay(k, [{ address: alice, amount: 1 }], { changeAddress: bob }), NONE);
  assert.ok((await pay(k, [{ address: alice, amount: 1 }], { changeAddress: own.address })).rawhex);
});

test('its own two addresses need none', async () => {
  const k = key();
  assert.ok((await k.buildPayment({ toAddress: own.address, amount: 1, utxos: coins })).rawhex);
  assert.ok((await k.buildPayment({ toAddress: I, amount: 1, utxos: coins, changeAddress: I })).rawhex);
});

test('one that couldn\'t be built leaves its permit, and one that was taken back is gone', async () => {
  const k = key();
  const back = k.permit({ by: 'typed', outputs: [{ address: alice, amount: 20 }] });
  await assert.rejects(pay(k, [{ address: alice, amount: 20 }]), (e) => e.code !== 'NO_PERMIT');
  assert.ok((await pay(k, [{ address: alice, amount: 20 }], { utxos: [{ ...coins[0], satoshis: 30e8 }] })).rawhex);
  back();
  k.permit({ by: 'typed', outputs: [{ address: alice, amount: 1 }] })();
  await assert.rejects(pay(k, [{ address: alice, amount: 1 }]), NONE);
  assert.throws(() => k.permit({ by: 'me', outputs: [{ address: alice, amount: 1 }] }));
  assert.throws(() => k.permit({ by: 'gate', outputs: [] }));
});

test('each key has its own permits', async () => {
  const [a, b] = [key(), key()];
  a.permit({ by: 'gate', outputs: [{ address: alice, amount: 1 }] });
  await assert.rejects(pay(b, [{ address: alice, amount: 1 }]), NONE);
});

test('every place in this program that pays notes a permit first, and a new one is seen here', () => {
  const src = path.join(__dirname, '..', 'src');
  const found = {};
  for (const file of fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js') && f !== path.join('signer', 'light.js'))) {
    const text = withoutComments(fs.readFileSync(path.join(src, file), 'utf8'));
    const pays = (text.match(/\b(?:agent\.(?:sendMultiPayment|sendCurrency)|key\.(?:buildPayment|buildMultiPayment)|proveHireSpend)\((?!\{\s*seedHex,)/g) || []).length;
    const permits = (text.match(/\bpermitFor\(agent, |\bkey\.permit(?:\?\.)?\(/g) || []).length;
    if (pays) found[file] = [pays, permits];
  }
  assert.deepEqual(found, {
    [path.join('buy', 'hire-run.js')]: [1, 2], // a person's yes, and the gate's
    [path.join('buy', 'pay-run.js')]: [2, 3], // a job, and an order of data (dataset-sale-pay.js says which)
    'buyer-extend.js': [1, 1],
    'buyer-rework.js': [1, 1],
    'cli.js': [3, 3], // a refund, a contract, and a payment from the private address
    'fee-tank.js': [1, 0], // to the key's own address
    'wallet.js': [1, 1],
  }, 'a payment without permitFor (src/signer/permits.js) is refused by the key');
});
