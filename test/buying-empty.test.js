'use strict';
/** `buyer empty` as somebody runs it: how much goes out of the wallet, to whom, and what is said before. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { rpcChainSource } = require('../src/access-contract-keycheck');
const { emptyBuyer } = require('../src/buying/empty');
const { TESTNET_DEFAULT_RPC_URL } = require('../src/chain-rpc');
const { BOB, EVE, I } = require('./helpers/buying-world');
const { shop, refused, at, FEE, R } = require('./helpers/empty-buyer');

test('all that is left, less the network\'s fee, goes to the one that can take it back, and that is said before', async (t) => {
  let before;
  const w = await shop(t, { typed: [() => { before = w.sent.length; return 'y'; }], coins: [300_000_000, 199_990_000, 70_000] });
  w.keep({ takenBackBy: { revoker: EVE, recoverer: EVE } }); // a file here is no word of the chain
  const { code, out } = await w.run('buyer', 'empty', 'newbie');
  assert.equal(code, 0, out);
  assert.equal(before, 0, 'nothing leaves before the yes');
  assert.deepEqual(w.sent.map(({ in: coins, to }) => [coins, to]), [[3, [['bob', 500_060_000 - FEE]]]]);
  const [said, after] = out.split('(y/N)');
  assert.match(said, /5\.0005 VRSCTEST/);
  assert.ok(said.includes(`bob.VRSCTEST@ (${BOB})`), out);
  assert.match(said, /can't buy.* until .*money/s);
  assert.ok(after.includes(w.sent[0].txid));
  assert.equal(w.stamp().txid, w.sent[0].txid, 'the next payment waits for this one');
});

test('--yes asks nothing where somebody can take it back', async (t) => {
  const w = await shop(t);
  const { code, out } = await w.run('buyer', 'empty', 'newbie', '--yes');
  assert.equal(code, 0, out);
  assert.deepEqual(w.sent[0].to, [['bob', 500_000_000 - FEE]]);
  assert.doesNotMatch(out, /y\/N/);
});

test('--yes is no yes to another one than was noted here, or where nothing is noted: a person says it', async (t) => {
  for (const [noted, why] of [[EVE, new RegExp(`noted .*${EVE}.*bob\\.VRSCTEST@`, 's')], [undefined, /nothing is noted here/i]]) {
    const w = await shop(t);
    w.keep({ takenBackBy: noted && { revoker: BOB, recoverer: noted } });
    const out = await refused(w, why, '--yes');
    assert.doesNotMatch(out, /pass --yes/);
    const asked = await shop(t, { typed: ['n', 'y'] });
    asked.keep({ takenBackBy: noted && { revoker: BOB, recoverer: noted } });
    await refused(asked, why, '--yes');
    const { code, out: said } = await asked.run('buyer', 'empty', 'newbie', '--yes');
    assert.equal(code, 0, said);
    assert.deepEqual(asked.sent.map((s) => s.to), [[['bob', 500_000_000 - FEE]]]);
    assert.equal(asked.questions.length, 2);
  }
});

test('a node that is behind, or doesn\'t say how far it is, names nobody who gets the money', async (t) => {
  const w = await shop(t, { typed: ['y'] });
  for (const [age, why] of [[3700, /newest block of your Verus node is from .* more than an hour/], [-3700, /this computer's clock/], [null, /doesn't say/]]) {
    w.tipAge = age;
    await refused(w, why, '--yes');
    await refused(w, why);
  }
  assert.equal(w.questions.length, 0);
  w.tipAge = 3500;
  assert.equal((await w.run('buyer', 'empty', 'newbie', '--yes')).code, 0);
  const later = await shop(t, { typed: [() => { later.tipAge = 7200; return 'y'; }] });
  await refused(later, /more than an hour/);
});

test('the node that this program asks by itself is called by its address, not yours', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { describe } = rpcChainSource({ url: TESTNET_DEFAULT_RPC_URL, network: 'verustest', fetchImpl: () => { throw new Error('nothing is called'); } });
  const client = { getMyJobs: async () => ({ data: [] }), getUtxos: async () => ({ utxos: at(I, 500_000_000) }) };
  const d = {
    dir, network: 'verustest', coin: 'VRSCTEST', say() {}, unlock() {}, hold: async () => ({ release() {} }),
    door: { list: () => ['newbie'], facts: () => ({ role: 'buyer' }), load: () => ({ iAddress: I, address: R }) },
    sessionOf: () => ({ client, authenticate() {}, stop() {} }),
    chain: { describe, getTime: async () => Date.now() / 1000, getIdentityNow: async () => null },
  };
  await assert.rejects(emptyBuyer('newbie', { yes: true }, d), /^Error: The node https:\/\/api\.verustest\.net doesn't show/);
  d.chain.getTime = async () => 1000;
  await assert.rejects(emptyBuyer('newbie', { yes: true }, d), /The newest block of the node https:\/\/api\.verustest\.net is from/);
  d.chain.getTime = async () => { throw new Error('away'); };
  await assert.rejects(emptyBuyer('newbie', { yes: true }, d), /couldn't be asked of the node https:\/\/api\.verustest\.net \(away\)/);
});

test('each payment has a last block, 60 after the newest one; while nobody says how far the chain is, nothing is signed', async (t) => {
  const w = await shop(t, { coins: Array.from({ length: 60 }, () => 1_000_000) });
  for (const answer of [[200, { data: {} }], [503, { error: { code: 'X', message: 'no' } }]]) {
    w.j41.more['GET /v1/tx/info'] = () => answer;
    const { code, out } = await w.run('buyer', 'empty', 'newbie', '--yes');
    assert.deepEqual([code, w.sent, w.stamp()], [1, [], null], out);
    assert.match(out, /How far the chain is couldn't be found out, so nothing was signed/);
  }
  w.j41.more['GET /v1/tx/info'] = () => [200, { data: { blockHeight: 5000 } }];
  assert.equal((await w.run('buyer', 'empty', 'newbie', '--yes')).code, 0);
  assert.deepEqual(w.sent.map((s) => s.last), [5060, 5060]);
});

test('no answer, or a no, sends nothing', async (t) => {
  const w = await shop(t, { typed: [''] });
  await refused(w, /It stays where it is/);
  const nobody = await shop(t);
  await refused(nobody, /Nobody answered, so nothing was sent.*--yes/);
});

test('one that is revoked, unknown or can\'t be looked up gets nothing, and neither does anybody else', async (t) => {
  const w = await shop(t);
  w.onChain[BOB] = { flags: 0x8000 };
  await refused(w, /bob\.VRSCTEST@.* is revoked/, '--yes');
  w.onChain[BOB] = {};
  w.onChain[I] = { revocationauthority: BOB, recoveryauthority: BOB, flags: 0x8000 };
  await refused(w, /newbie is revoked/, '--yes');
  const ghost = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
  w.onChain[I] = { revocationauthority: ghost, recoveryauthority: ghost };
  await refused(w, /doesn't show/, '--yes');
  w.j41.more['POST /chain'] = () => [503, {}];
  await refused(w, /couldn't be asked of your Verus node/, '--yes');
});

test('where nobody can take it back, an address is asked for and said in full before the yes', async (t) => {
  const w = await shop(t, { owner: null, typed: [R, 'n', R, 'y'] });
  const no = await refused(w, /Nobody can take newbie back/);
  assert.ok(no.split('(y/N)')[0].split('\n').slice(-3).join('\n').includes(R), 'once more, right before the question');
  const { code, out } = await w.run('buyer', 'empty', 'newbie');
  assert.equal(code, 0, out);
  assert.deepEqual(w.sent.map((s) => s.to), [[['R', 500_000_000 - FEE]]]);
  assert.equal(w.questions.length, 4);

  const named = await shop(t, { owner: null, typed: ['eve', 'y'] });
  assert.equal((await named.run('buyer', 'empty', 'newbie')).code, 0);
  assert.deepEqual(named.sent[0].to, [['eve', 500_000_000 - FEE]]);
  assert.match(named.questions[1], new RegExp(`eve\\.VRSCTEST@ \\(${EVE}\\)`));
});

test('the one who recovers it gets the money, and one of the two rights alone takes nothing back', async (t) => {
  const w = await shop(t, { owner: null });
  const platform = platformIAddressOf('verustest');
  for (const [revoker, recoverer] of [[I, BOB], [BOB, I], [platform, platform], [BOB, platform]]) {
    w.onChain[I] = { revocationauthority: revoker, recoveryauthority: recoverer };
    await refused(w, /Nobody can take newbie back/, '--yes');
  }
  w.onChain[I] = { revocationauthority: EVE, recoveryauthority: BOB };
  w.keep({ takenBackBy: { revoker: BOB, recoverer: BOB } });
  assert.equal((await w.run('buyer', 'empty', 'newbie', '--yes')).code, 0);
  assert.deepEqual(w.sent[0].to, [['bob', 500_000_000 - FEE]]);
});

test('--yes stands for no address, and one that is wrong, its own or revoked is not taken', async (t) => {
  const w = await shop(t, { owner: null });
  const out = await refused(w, /--yes/, '--yes');
  assert.doesNotMatch(out, /Which address/);
  const own = w.rig.facts('newbie').address;
  for (const [typed, why] of [[`${R.slice(0, -1)}${R.endsWith('1') ? '2' : '1'}`, /There is no/], ['newbie.agentplatform@', /its own/], [own, /its own/], [EVE, /revoked/], ['iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', /There is no/], ['zs1abc', /There is no/], ['', /Nothing was sent/]]) {
    const bad = await shop(t, { owner: null, typed: [typed === own ? () => bad.rig.facts('newbie').address : typed, 'y'] });
    bad.onChain[EVE] = { flags: 0x8000 };
    await refused(bad, why);
    assert.equal(bad.questions.length, 1, typed);
  }
});

test('more pieces than one payment takes go in several, and each is said', async (t) => {
  const w = await shop(t, { coins: Array(51).fill(1_000_000) });
  const own = w.rig.facts('newbie').address;
  // A small piece at the address of its key stays, for the chain's fees. A larger one goes along.
  w.coins.push(...at(own, 2_000_000, 300_000_000));
  const { code, out } = await w.run('buyer', 'empty', 'newbie', '--yes');
  assert.equal(code, 0, out);
  assert.deepEqual(w.sent.map((s) => [s.in, s.to]), [[50, [['bob', 349_000_000 - FEE]]], [2, [['bob', 2_000_000 - FEE]]]]);
  assert.match(out, /3\.5098 VRSCTEST/);
  assert.match(out, /2 transactions/);
  for (const { txid } of w.sent) assert.ok(out.includes(txid));
  assert.equal(w.stamp().txid, w.sent[1].txid);
});

test('what Junction41 gave a new name goes along, because it can pay a hire: only small pieces stay for the chain\'s fees, whatever Junction41 gives', async (t) => {
  const w = await shop(t, { coins: [] });
  const own = w.rig.facts('newbie').address;
  w.coins = at(own, 100_000_000, 2_000_000);
  const { code, out } = await w.run('buyer', 'empty', 'newbie', '--yes');
  assert.equal(code, 0, out);
  assert.deepEqual(w.sent.map((s) => [s.in, s.to]), [[1, [['bob', 100_000_000 - FEE]]]], 'and the piece of 0.02 stays');
});

test('nothing there, or less than the network takes: nothing is sent, and nobody is asked for an address', async (t) => {
  const w = await shop(t, { owner: null, coins: [] });
  for (const coins of [[], [...at(I, 10_500), ...at(w.rig.facts('newbie').address, 2_000_000)]]) {
    w.coins = coins;
    const { code, out } = await w.run('buyer', 'empty', 'newbie');
    assert.deepEqual([code, w.sent], [0, []], out);
    assert.match(out, /[Nn]othing/);
  }
});
