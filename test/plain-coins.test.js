'use strict';
/**
 * A piece of money can hold another currency beside the chain's coin. What leaves a wallet here is the coin alone, so such a piece stays where it is, no
 * balance counts it as money to spend, and it is said that it is there.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { BOB, I } = require('./helpers/buying-world');
const { shop, refused, at, FEE } = require('./helpers/empty-buyer');
const { mixed, plain } = require('./helpers/mixed-coins');
const { testKey, realIdentityData, identityOfTx } = require('./helpers/real-identity');
const { generateKeypair } = require('../src/keygen');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { summarizeUtxos, planFeeSweep } = require('../src/fee-tank');
const { buildEarningsRow, buildWalletRow, summarizeFleet } = require('../src/wallet');
const { buildIdentityUpdateTx } = require('../src/identity-update');
const { waitForStartingMoney } = require('../src/starting-money');
const { leftInWords } = require('../src/plain-coins');

const R = generateKeypair('verustest').address;
const spentBy = (rawhex) => Transaction.fromHex(rawhex, networks.verustest).ins.map((i) => Buffer.from(i.hash).reverse().toString('hex'));

test('buyer empty: the plain pieces go, and it says how much stays, which currency, and that it is safe', async (t) => {
  const w = await shop(t);
  const own = w.rig.facts('newbie').address;
  w.coins = [...at(I, 300_000_000), mixed(I, 49_990_000), mixed(I, 1_000_000), ...at(I, 200_000_000), mixed(own, 300_000_000)];
  const { code, out } = await w.run('buyer', 'empty', 'newbie', '--yes');
  assert.equal(code, 0, out);
  assert.deepEqual(w.sent.map(({ in: pieces, to }) => [pieces, to]), [[2, [['bob', 500_000_000 - FEE]]]]);
  assert.match(out, /4\.9999 VRSCTEST go from newbie to bob\.VRSCTEST@/);
  assert.match(out, /3\.5099 VRSCTEST stay where they are, in 3 pieces of money that hold another currency too \(30 bridge\)/);
  assert.match(out, /They are safe there/);
  assert.ok(out.includes(BOB));
});

test('buyer empty: with nothing but such pieces nobody is asked and nothing is sent, also where Junction41 is older and names no currency', async (t) => {
  for (const [isNamed, says] of [[true, /hold another currency too \(10 bridge\)/], [false, /may hold another currency too/]]) {
    const w = await shop(t, { owner: null });
    w.coins = [mixed(I, 49_990_000, { isNamed })];
    const { code, out } = await w.run('buyer', 'empty', 'newbie');
    assert.deepEqual([code, w.sent, w.questions], [0, [], []], out);
    assert.match(out, /Nothing lies at newbie that could be sent/);
    assert.match(out, /0\.4999 VRSCTEST stay where they are, in 1 piece of money/);
    assert.match(out, isNamed ? /that holds another currency too \(10 bridge\)/ : says);
  }
});

test('buyer empty: a yes that names an address changes nothing about them', async (t) => {
  const w = await shop(t, { typed: ['n'] });
  w.coins = [...at(I, 300_000_000), mixed(I, 49_990_000)];
  const out = await refused(w, /It stays where it is/);
  assert.match(out.split('(y/N)')[0], /0\.4999 VRSCTEST stay where they are/, 'said before the question');
});

test('what can pay a fee and what can be swept: the plain pieces, and beside them what is left alone', () => {
  const utxos = [plain(R, 5_000_000), mixed(R, 60_000_000), plain(I, 7_000_000), mixed(I, 80_000_000), mixed(I, 0), { satoshis: 3, address: R }];
  const s = summarizeUtxos(utxos, R);
  assert.deepEqual([s.feeSats, s.sweepableSats, s.feeUtxos.length, s.sweepableUtxos.length], [5_000_003, 7_000_000, 2, 1]);
  assert.deepEqual(s.left, { count: 3, satoshis: 140_000_000, currencies: [{ id: 'i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW', name: 'bridge', amount: 30 }] });
  assert.equal(planFeeSweep(summarizeUtxos([mixed(I, 80_000_000)], R)).reason, 'needs-external-funding');
  assert.deepEqual(summarizeUtxos(null, R).left, { count: 0, satoshis: 0, currencies: [] });
});

test('a row of the wallet and of the earnings: such money is no money to spend, and it is named', () => {
  const row = buildWalletRow({ agentId: 'a', rAddress: R, utxos: [mixed(R, 60_000_000), plain(I, 7_000_000)] });
  assert.deepEqual([row.feeSats, row.writes, row.sweepableSats, row.status, row.left.satoshis], [0, 0, 7_000_000, 'empty-sweepable', 60_000_000]);
  assert.equal(summarizeFleet([row]).totalFeeSats, 0);
  const said = buildEarningsRow({ agentId: 'a', utxoRes: { address: R, utxos: [mixed(R, 60_000_000), plain(R, 5_000_000)] }, network: 'verustest' }).tankText;
  assert.match(said, /^Tank: 0\.05\d* /);
  assert.match(said, /\[0\.6\d* beside another currency, left alone\]/);
});

test('the words: how much, in how many pieces, beside what; a name from the chain is cleaned; without such pieces there are none', () => {
  assert.equal(leftInWords(summarizeUtxos([plain(R, 5)], R).left, 'VRSCTEST'), null);
  const only = leftInWords(summarizeUtxos([mixed(I, 0)], R).left, 'VRSCTEST');
  assert.match(only, /^10 bridge stay where they are, in 1 piece of money without VRSCTEST\./);
  const odd = mixed(I, 5);
  odd.otherCurrencies = [{ ...odd.otherCurrencies[0], name: 'x\u001b[31m\ny' }];
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(leftInWords(summarizeUtxos([odd], R).left, 'VRSCTEST'), /[\u0000-\u001f]/);
});

test('a write on a VerusID pays its fee from a plain piece, or says why it can\'t', () => {
  const key = testKey();
  const build = (utxos) => buildIdentityUpdateTx({ wif: key.wif, identityData: realIdentityData({}, key), utxos, vdxfAdditions: {}, expiryHeight: 100 });
  const small = plain(key.address, 5_000_000);
  const hex = build([mixed(key.address, 60_000_000), small]);
  assert.equal(spentBy(hex)[0], small.txid);
  assert.equal(spentBy(hex).length, 2);
  assert.ok(identityOfTx(hex));
  assert.throws(() => build([mixed(key.address, 60_000_000)]), /^Error: No spendable R-address UTXOs for fee\. Fund .* 0\.6 VRSCTEST stay where they are, in 1 piece of money that holds another currency too \(10 bridge\)/);
  assert.throws(() => build([mixed(key.address, 60_000_000), plain(key.address, 5)]), /^Error: Insufficient funds: .* has 5e-8 VRSCTEST\. 0\.6 VRSCTEST stay/);
});

test('the starting money of a new VerusID is a plain piece', async () => {
  let asked = 0;
  const lines = [];
  await waitForStartingMoney({
    client: { getUtxos: async () => { asked += 1; return { utxos: [mixed(R, 60_000_000), ...(asked > 2 ? [plain(R, 5)] : [])] }; }, getIdentityRaw: async () => ({ data: { identity: { contentmultimap: {} } } }) },
    address: R, now: () => 0, sleep: async () => {}, log: (l) => lines.push(l),
  });
  assert.deepEqual([asked, lines.length], [3, 1]);
});
