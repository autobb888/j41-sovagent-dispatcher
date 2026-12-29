'use strict';
/** The last block of a payment: where it comes from, when a signed payment is over for good, and what is said where nobody knows how far the chain is. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { sendFailure, wasNeverSent } = require('../src/money-outcome');
const { buildNext, DEAD_AFTER_BLOCKS, isOver, lastBlockFor } = require('../src/payment-expiry');
const { newAgent } = require('../src/signer/session');
const { permitFor } = require('../src/signer/permits');
const utxolib = require('../src/verus-utxo-lib');
const { generateKeypair } = require('../src/keygen');
const { keyOf } = require('./helpers/key-of');

const NET = 'verustest';
const own = generateKeypair(NET);
const other = generateKeypair(NET).address;
const coins = [{ txid: '11'.repeat(32), vout: 0, satoshis: 10e8, height: 10, address: own.address }];
const NO_HEIGHT = { code: 'PAYMENT_NO_LAST_BLOCK', retryable: true, message: 'How far the chain is couldn\'t be found out, so nothing was signed. Try again in a few minutes.' };
const away = async () => { throw Object.assign(new Error('no answer'), { statusCode: 503 }); };

test('the last block is 60 after the newest one, and without a height there is none', async () => {
  assert.equal(await lastBlockFor({ getChainInfo: async () => ({ blockHeight: 1000 }) }), 1060);
  for (const answer of [{}, null, undefined, { blockHeight: null }, { blockHeight: 0 }, { blockHeight: -5 }, { blockHeight: '1000' }, { blockHeight: 1000.5 }, { blockHeight: NaN }]) {
    await assert.rejects(lastBlockFor({ getChainInfo: async () => answer }), NO_HEIGHT, JSON.stringify(answer));
  }
  await assert.rejects(lastBlockFor({ getChainInfo: away }), NO_HEIGHT);
});

test('a session that can\'t find out how far the chain is signs nothing, and its error says that nothing left', async () => {
  const agent = newAgent(keyOf({ wif: own.wif }), { apiUrl: 'https://api.example.test', network: NET });
  const sent = [];
  let info = {};
  agent.login = async () => {};
  Object.assign(agent.client, {
    getUtxos: async () => ({ utxos: coins }), getChainInfo: async () => info,
    broadcast: async (hex) => { sent.push(utxolib.Transaction.fromHex(hex, utxolib.networks[NET])); return { txid: sent.at(-1).getId() }; },
  });
  const outputs = [{ address: other, amount: 1 }];
  permitFor(agent, { by: 'gate', purpose: 'refund', outputs });
  const e = await agent.sendCurrency(other, 1).catch((err) => err);
  assert.deepEqual([e.code, sendFailure(e), wasNeverSent(e)], ['PAYMENT_NO_LAST_BLOCK', { ambiguous: false, txid: null }, true]);
  permitFor(agent, { by: 'typed', purpose: 'hire', outputs });
  await assert.rejects(agent.sendMultiPayment(outputs), NO_HEIGHT);
  assert.deepEqual(sent, []);
  info = { blockHeight: 1000 };
  await agent.sendCurrency(other, 1); // its permit is still there
  assert.deepEqual(sent.map((tx) => tx.expiryHeight), [1060]);
});

test('certainly nothing left: whoever signs was away, or there was no last block; and never where it may have left', () => {
  const says = (more, message = 'x') => wasNeverSent(Object.assign(new Error(message), more));
  assert.deepEqual([says({ isSignerAway: true }), says({ code: 'PAYMENT_NO_LAST_BLOCK' })], [true, true]);
  for (const more of [{ isSignerAway: true, broadcastAmbiguous: true }, { code: 'PAYMENT_NO_LAST_BLOCK', broadcastAmbiguous: true }, {}, { isSignerAway: 'no' }, { code: 'TIMEOUT' }, { statusCode: 503 }]) assert.equal(says(more), false, JSON.stringify(more));
  assert.deepEqual([wasNeverSent(null), wasNeverSent(undefined), wasNeverSent('PAYMENT_NO_LAST_BLOCK')], [false, false, false]);
});

test('a signed payment is over only when both sources are far enough behind its last block, and neither knows it', async () => {
  const key = keyOf({ wif: own.wif });
  const signed = async (expiryHeight) => {
    const { rawhex } = await key.buildPayment({ toAddress: own.address, amount: 1, utxos: coins, expiryHeight });
    return { rawhex, txid: utxolib.Transaction.fromHex(rawhex, utxolib.networks[NET]).getId(), network: NET };
  };
  const paid = await signed(1060);
  const unknown = async () => { throw Object.assign(new Error('Transaction not found'), { code: 'TX_NOT_FOUND', statusCode: 404 }); };
  const DEAD = 1060 + DEAD_AFTER_BLOCKS;
  /** What Junction41 (`client`) and the own source say, both of them that it is over; `more` changes one of them. */
  const ask = (one, { client, source } = {}) => isOver(one, {
    client: { getChainInfo: async () => ({ blockHeight: DEAD }), getTxStatus: unknown, ...client },
    source: { describe: () => ({ state: 'configured' }), getHeight: async () => DEAD, getTransaction: async () => null, ...source },
  });
  assert.equal(DEAD_AFTER_BLOCKS, 10);
  assert.equal(await ask(paid), true);
  const is = { txid: paid.txid, confirmations: 0 };
  for (const [what, more] of Object.entries({
    'Junction41 doesn\'t say how far the chain is': { client: { getChainInfo: away } },
    'Junction41 says no height': { client: { getChainInfo: async () => ({}) } },
    'Junction41 is a block short': { client: { getChainInfo: async () => ({ blockHeight: DEAD - 1 }) } },
    'Junction41 doesn\'t say whether it knows it': { client: { getTxStatus: away } },
    'Junction41 answers with nothing': { client: { getTxStatus: async () => null } },
    'Junction41 knows it': { client: { getTxStatus: async () => is } },
    'the own source doesn\'t say how far the chain is': { source: { getHeight: away } },
    'the own source is a block short': { source: { getHeight: async () => DEAD - 1 } },
    'the own source says no height': { source: { getHeight: async () => undefined } },
    'the own source doesn\'t say whether it knows it': { source: { getTransaction: away } },
    'the own source answers with nothing': { source: { getTransaction: async () => undefined } },
    'the own source knows it': { source: { getTransaction: async () => is } },
    'there is no own source': { source: { getHeight: undefined, getTransaction: undefined } },
  })) assert.equal(await ask(paid, more), false, what);
  // The block that had it was replaced, and by now nothing can take it back.
  const theirs = { getTxStatus: async () => ({ ...is, orphaned: true }) };
  const ours = { getTransaction: async () => ({ ...is, blockhash: 'aa', height: -1 }) };
  assert.deepEqual(await Promise.all([{ client: theirs, source: ours }, { client: theirs }, { source: ours }].map((more) => ask(paid, more))), [true, true, true]);
  assert.equal(await ask(paid, { client: theirs, source: { getTransaction: async () => ({ ...is, blockhash: 'aa', confirmations: 1 }) } }), false, 'another block has it');
  // One of an older version has no last block: it can still be mined, however long it takes.
  const tx = utxolib.Transaction.fromHex(paid.rawhex, utxolib.networks[NET]);
  tx.expiryHeight = 0;
  assert.equal(await ask({ rawhex: tx.toHex(), txid: tx.getId(), network: NET }), false, 'no last block in the transaction');
  assert.equal(await ask({ ...paid, txid: 'ab'.repeat(32) }), false, 'the note names another transaction');
  assert.equal(await ask({ ...paid, rawhex: 'zz' }), false, 'nobody can read it');
});

test('the payment in the place of one that is over is held against its coins, whatever built it; any other error ends it', async () => {
  const key = keyOf({ wif: own.wif });
  const more = { txid: '33'.repeat(32), vout: 2, satoshis: 20e8, height: 10, address: own.address };
  const pay = (utxos) => async () => (await key.buildPayment({ toAddress: other, amount: 1, utxos, fee: 10_000, expiryHeight: 1060 })).rawhex;
  const first = { coins: [`${coins[0].txid}:0`] };
  const no = async (why) => { asked.push(why); return false; };
  const asked = [];
  const permits = () => key.permit({ by: 'gate', purpose: 'refund', outputs: [{ address: other, amount: 1 }] });
  permits();
  assert.equal(await buildNext({ ...first, build: pay([more]), ask: no }), null, 'one that spends another coin isn\'t given out');
  assert.match(asked[0], /it can't: they are spent, or nobody knows them/);
  permits();
  assert.deepEqual((await buildNext({ ...first, build: pay(coins), ask: no })).coins, first.coins);
  permits();
  assert.deepEqual((await buildNext({ coins: null, build: pay([more]), ask: no })).coins, [`${more.txid}:2`]);
  await assert.rejects(buildNext({ ...first, build: async () => { throw Object.assign(new Error('away'), { code: 'NODE_AWAY' }); }, ask: no }), { code: 'NODE_AWAY' });
  assert.equal(asked.length, 1);
});
