'use strict';
/** Coins that wait for a block are no empty wallet: nothing was sent, nobody has to send money, and it goes on by itself. An SDK that doesn't know this says the old words. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildWith, coinsWait, orThatTheyWait, waitingOf } = require('../src/coins-wait');
const { classifyInboxFailure, isFundingFailure } = require('../src/inbox-deadletter');
const { isPreBroadcastFailure, sendFailure, wasNeverSent } = require('../src/money-outcome');
const { writeIdentityUpdate } = require('../src/onchain-listing');
const { offerChain } = require('./helpers/offer-chain');
const { testKey } = require('./helpers/real-identity');
const { keyOf } = require('./helpers/key-of');

const waits = (not = 'sent') => Object.assign(new Error(`Your coins are waiting for the next block. Try again in a minute or two. Nothing was ${not}.`), { code: 'COINS_WAIT_FOR_BLOCK' });
const some = Object.assign(new Error('Some of your coins are waiting for the next block, and the others are too few: 20000 satoshis are needed, and 5000 can be spent now. Try again in a minute or two. Nothing was sent.'), { code: 'COINS_WAIT_FOR_BLOCK' });

test('the code always means that nothing was sent, for no fault of an item and with no advice to send money; the old words still mean an empty wallet', () => {
  for (const e of [waits(), waits('written'), some]) {
    assert.deepEqual([coinsWait(e), classifyInboxFailure(e), isFundingFailure(e)], [true, 'contention', false]);
    assert.deepEqual([isPreBroadcastFailure(e), sendFailure(e, { flagged: false }), wasNeverSent(e)], [true, { ambiguous: false, txid: null }, true]);
  }
  const old = new Error('No UTXOs available — wallet is empty');
  assert.deepEqual([coinsWait(old), classifyInboxFailure(old), isFundingFailure(old), isPreBroadcastFailure(old), wasNeverSent(old)], [false, 'transient', true, true, false]);
  assert.equal(sendFailure(Object.assign(waits(), { broadcastAmbiguous: true }), { flagged: true }).ambiguous, true);
});

test('what waits is the balance without the coins that can be spent, and nothing where nobody says it', async () => {
  const has = (satoshis) => ({ balances: [{ currency: 'VRSCTEST', satoshis }] });
  assert.deepEqual([waitingOf(has(900), [{ satoshis: 400 }]), waitingOf(has(400), [{ satoshis: 400 }]), waitingOf(has(300), [{ satoshis: 400 }]), waitingOf(null, []), waitingOf({ balance: 9 }, [])], [500, 0, 0, 0, 0]);
  const dry = new Error('No spendable R-address UTXOs for fee.');
  for (const client of [{}, { getBalance: async () => { throw new Error('503'); } }, { getBalance: async () => has(0) }]) assert.equal(await orThatTheyWait(client, [], dry), dry);
  const client = { getBalance: async () => has(900) };
  await assert.rejects(buildWith(client, [], async () => { throw dry; }), { code: 'COINS_WAIT_FOR_BLOCK' });
  await assert.rejects(buildWith(client, [], async () => { throw new Error('something else'); }), /^Error: something else$/);
  assert.equal(await buildWith(client, [], async () => 'hex'), 'hex');
});

test('a listing that is written while the change of the last write waits: the wait is named, and an empty wallet as before', async () => {
  const key = testKey();
  const chain = offerChain({}, key, { kind: 'agent', name: 'ada' });
  const write = (over) => writeIdentityUpdate({
    client: { ...chain.client, ...over }, key: keyOf(key), expiryForIdentity: (tip) => tip + 200,
    plan: () => ({ ok: true, vdxfAdditions: { [require('../src/key-names').keyAddress('listing.displayname', 'verustest', 'new')]: [Buffer.from('Ada').toString('hex')] } }),
  });
  const none = { getUtxos: async () => ({ utxos: [] }) };
  const few = { getUtxos: async () => ({ utxos: [{ ...(await chain.client.getUtxos()).utxos[0], satoshis: 600 }] }) };
  const has = { getBalance: async () => ({ balances: [{ currency: 'VRSCTEST', satoshis: 97_000_000 }] }) };
  for (const over of [none, few]) await assert.rejects(write({ ...over, ...has }), (e) => coinsWait(e) && /waiting for the next block\. Try again in a minute or two\. Nothing was written\.$/.test(e.message));
  await assert.rejects(write(none), { code: 'NO_UTXOS' });
  await assert.rejects(write(few), /Insufficient funds/);
  assert.deepEqual(chain.sent, []);
});

test('a name that is only registered: its first coins are named, and one that has written something is told to fund the address, as before', async () => {
  const key = testKey();
  const { keyAddress } = require('../src/key-names');
  const kind = { [keyAddress('listing.kind', 'verustest', 'new')]: [Buffer.from('agent').toString('hex')] };
  const add = { [keyAddress('listing.displayname', 'verustest', 'new')]: [Buffer.from('Ada').toString('hex')] };
  const write = (map) => {
    const chain = offerChain(map, key, { kind: 'agent', name: 'ada' });
    return writeIdentityUpdate({ client: { ...chain.client, getUtxos: async () => ({ utxos: [] }) }, key: keyOf(key), expiryForIdentity: (tip) => tip + 200, plan: () => ({ ok: true, vdxfAdditions: add }) });
  };
  await assert.rejects(write(kind), (e) => e.code === 'NO_UTXOS'
    && e.message === `This name is new: Junction41 sends its first coins within a minute or two of the registration. Run this again then. Nothing was written. If none come, send some to ${key.address}.`);
  await assert.rejects(write({ ...kind, ...add }), /Fund the agent and retry/);
});
