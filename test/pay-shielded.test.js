'use strict';
/**
 * The real `pay-shielded` against the fake Junction41 of pay-scene.js, with a stand-in for its wallet and prover: it pays only
 * the seller, and its payment has the same note as every other one, so that no command can pay the job a second time.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { outputScriptFor } = require('../src/shield-live');
const { coinsOf } = require('../src/tx-coins');
const { scene, idOf, JOB, SELLER, THIEF, NAME } = require('./helpers/pay-scene');

const fixture = (name) => path.join(__dirname, 'fixtures', name);
const env = { NODE_OPTIONS: `--require ${fixture('buyer-kill.js')} --require ${fixture('shielded-wallet.js')}`, J41_LIGHTWALLETD: '127.0.0.1:1' };
const PAY = ['pay', 'agent-1', JOB];
const SHIELDED = ['pay-shielded', 'agent-1', JOB];
/** Whom a transaction of the stand-in pays: [[script, satoshis], ...]. */
const paidBy = (hex) => JSON.parse(/\{"outs".*$/s.exec(Buffer.from(hex, 'hex').toString('latin1'))[0]).outs;
const world = async (t, over) => {
  const w = await scene(t, { looks: true, ...over });
  return { ...w, shield: (more = [], how = {}) => w.run([...SHIELDED, ...more], { env, ...how }) };
};
const scriptOf = (address) => outputScriptFor(address, 'verustest');

test('it pays the key of the seller by the Verus node, whichever address Junction41 names, and reports it', async (t) => {
  for (const names of ['the key', 'the identity', 'a thief']) {
    const { s, shield } = await world(t);
    const key = s.payTo;
    s.payTo = { 'the key': key, 'the identity': SELLER, 'a thief': generateKeypair('verustest').address }[names];
    s.job.payment.address = s.payTo;
    const { out } = await shield();
    assert.deepEqual([out.ok, out.code, s.shielded.length, s.broadcasts], [true, 'SHIELDED_HIRE_SUBMITTED', 1, []], `${names}: ${JSON.stringify(out)}`);
    assert.deepEqual(paidBy(s.shielded[0]).slice(0, 2), [[scriptOf(key), '200000000'], [scriptOf(s.job.payment.platformFeeAddress), '10000000']], names);
    assert.deepEqual([out.txid, s.reported], [idOf(s.shielded[0]), [out.txid]]);
    const again = await shield();
    assert.deepEqual([again.out.ok, again.out.txid, s.shielded.length], [true, out.txid, 1], 'the same again sends nothing');
  }
});

test('another seller than the one it was ordered from, a job that nobody ordered here, another fee address: nothing is paid', async (t) => {
  const lie = await world(t);
  Object.assign(lie.s.job, { sellerVerusId: THIEF });
  lie.s.sellers[THIEF] = generateKeypair('verustest').address;
  assert.equal((await lie.shield()).out.code, 'PAY_SELLER_DIFFERS');
  const website = await world(t, { noted: null });
  assert.equal((await website.shield()).out.code, 'PAY_SELLER_UNKNOWN');
  const { stdout, stderr } = await website.shield([], { typed: '' });
  assert.ok(stdout.includes(`seller ${NAME} (${SELLER})`), `without --yes it shows who it is: ${stdout} ${stderr}`);
  const fee = await world(t);
  assert.equal((await fee.shield([], { env: { ...env, J41_PLATFORM_FEE_ADDRESS: generateKeypair('verustest').address } })).out.code, 'PAY_FEE_ADDRESS');
  const inQr = await world(t);
  inQr.s.qrFeeAddress = generateKeypair('verustest').address; // only there
  assert.equal((await inQr.shield([], { env: { ...env, J41_PLATFORM_FEE_ADDRESS: inQr.s.job.payment.platformFeeAddress } })).out.code, 'PAY_FEE_ADDRESS');
  const much = await world(t);
  much.s.job.payment.feeAmount = 1;
  assert.equal((await much.shield()).out.code, 'AMOUNT_MISMATCH');
  for (const { s } of [lie, website, fee, inQr, much]) assert.deepEqual([s.shielded, s.broadcasts], [[], []]);
  assert.equal((await website.shield(['--seller', 'shop.agentplatform@'])).out.code, 'PAY_AMOUNT_UNKNOWN');
  assert.equal((await website.shield(['--seller', 'shop.agentplatform@', '--amount', String(website.s.job.amount)])).out.ok, true);
});

test('killed while it sends: `pay` doesn\'t pay it a second time, and the next pay-shielded sends the same transaction again', async (t) => {
  const { s, shield, run } = await world(t);
  await shield([], { kill: true });
  assert.equal(s.shielded.length, 1);
  const [first] = s.shielded;
  for (const more of [[], ['--pay-again'], ['--force'], ['--txid', 'ab'.repeat(32)]]) {
    const { out } = await run([...PAY, ...more]);
    assert.deepEqual([out.ok, out.code, out.txid], [false, 'PAY_PENDING', idOf(first)], `${more}: ${out.message}`);
    assert.match(out.message, /from a shielded note may have gone out .*Nothing was sent now\. Do not pay in another way\. What became of it says: j41-dispatcher pay-shielded agent-1 .* --yes$/);
  }
  const looked = await shield([], { typed: '' });
  assert.match(looked.stderr, /went out already\. Nothing was sent now\. To see how it ended: j41-dispatcher pay-shielded agent-1 .* --yes/);
  const { out } = await shield();
  assert.deepEqual([out.ok, out.txid, s.reported], [true, idOf(first), [idOf(first)]], JSON.stringify(out));
  assert.deepEqual([[...new Set(s.shielded)], s.broadcasts], [[first], []], 'one transaction');
  assert.equal((await run(PAY)).out.ok, false, 'and it is not paid from the wallet after that');
  assert.deepEqual(s.broadcasts, []);
});

test('lightwalletd says no: it may be there all the same, so nothing new is sent until that one can never go through', async (t) => {
  for (const next of ['pay-shielded', 'pay']) {
    const { s, shield, run } = await world(t);
    s.onBroadcast = 'refused';
    const { out } = await shield();
    assert.deepEqual([out.ok, out.code, out.txid], [false, 'PAY_UNKNOWN', idOf(s.shielded[0])]);
    assert.match(out.message, /Do not pay in another way\./);
    s.height = 1050; // its last block is 1040, and ten more to be sure
    for (const more of [['--pay-again'], ['--pay-again'], []]) { await shield(more); s.height += 1; }
    assert.equal(new Set(s.shielded).size, 1, 'the same one each time');
    s.onBroadcast = null;
    const other = next === 'pay' ? (...more) => run([...PAY, ...more]) : (...more) => shield(more);
    const dead = await other();
    assert.deepEqual([dead.out.ok, dead.out.code], [false, 'PAY_EXPIRED'], `${next}: ${JSON.stringify(dead.out)}`);
    assert.match(dead.out.message, /j41-dispatcher pay-shielded .* --pay-again$/, 'the way that can\'t pay twice');
    const paid = await other('--pay-again');
    assert.deepEqual([paid.out.ok, new Set(s.shielded).size, s.broadcasts.length], next === 'pay' ? [false, 1, 0] : [true, 2, 0], JSON.stringify(paid.out));
  }
});

test('a new one spends the same note as the first, so that only one of them can be mined; from the wallet it goes only at the owner\'s risk', async (t) => {
  const { s, shield, run } = await world(t);
  s.onBroadcast = 'refused';
  await shield();
  const first = s.shielded[0];
  s.height = 1050;
  for (let i = 0; i < 3; i += 1) { await shield(); s.height += 1; }
  s.onBroadcast = null;
  // By itself the wallet would take another note now.
  const notes = (NOTES, ...more) => shield(['--pay-again', ...more], { env: { ...env, NOTES } });
  const wallet = await run([...PAY, '--pay-again']);
  assert.deepEqual([wallet.out.code, s.broadcasts], ['PAY_COINS_SPENT', []]);
  assert.match(wallet.out.message, /Send the new one the same way: j41-dispatcher pay-shielded agent-1 \S+ --yes --pay-again\. /);
  const other = await notes('2');
  assert.deepEqual([other.out.ok, other.out.code, new Set(s.shielded).size], [false, 'PAY_COINS_SPENT', 1], other.out.message);
  const { out } = await notes('21');
  assert.deepEqual([out.ok, new Set(s.shielded).size], [true, 2], JSON.stringify(out));
  assert.deepEqual(coinsOf(s.shielded.at(-1)), coinsOf(first));

  const risky = await world(t);
  risky.s.onBroadcast = 'refused';
  await risky.shield();
  risky.s.height = 1050;
  for (let i = 0; i < 3; i += 1) { await risky.shield(); risky.s.height += 1; }
  risky.s.onBroadcast = null;
  const paid = await risky.run([...PAY, '--pay-again', '--risk-paying-twice']);
  assert.deepEqual([paid.out.ok, risky.s.broadcasts.length], [true, 1], paid.out.message);
});

test('a payment from the wallet that was cut off isn\'t made again from a shielded note', async (t) => {
  const { s, shield, run } = await world(t);
  await run(PAY, { kill: true });
  const { out } = await shield(['--pay-again']);
  assert.deepEqual([out.ok, out.code, s.shielded], [false, 'PAY_PENDING', []]);
  assert.match(out.message, /j41-dispatcher pay agent-1/);
});
