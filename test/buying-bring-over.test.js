'use strict';
/**
 * Junction41 sends a new name its first money to the address of its key, and a VerusID that only buys pays from its i-address. Before a payment that has
 * too little there, what lies at the other address comes over: once, to its own i-address, and never beside another payment of this wallet.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bringOver, toBring, tooLittle } = require('../src/buying/bring-over');
const { fullKey } = require('../src/signer/full');
const { lightKey } = require('../src/signer/light');
const { openLight } = require('../src/signer/light-package');
const { generateKeypair } = require('../src/keygen');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { mixed, plain, scriptOf } = require('./helpers/mixed-coins');
const { nodeWallet } = require('./helpers/node-wallet');

const I = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
const mine = generateKeypair('verustest');
const FEE = 10_000;
const STAYS = 2_000_000;
/** A hire for 0.5 with Junction41's fee, and what the chain takes. */
const NEED = 52_500_000 + FEE;
const HEIGHT = 5000;

/** The wallet of a buyer. `w.mines`: a block takes what was sent; else it waits. Time passes only while somebody sleeps. */
function wallet({ coins = [plain(mine.address, 1e8)], role = 'buyer', mines = true, isFull = false, more = {}, ...facts } = {}) {
  const w = { coins, mines, sent: [], log: [], said: [], at: 1_000_000_000_000, looks: 0, onSend: null, busy: null };
  const who = { id: 'shop', network: 'verustest', address: mine.address, publicKey: openLight().signerOf({ wif: mine.wif, network: 'verustest' }).publicKey, iAddress: I, identity: 'shop.agentplatform@', role };
  const key = isFull ? fullKey({ ...who, node: () => ({ call: w.node.call }) }) : lightKey({ ...who, wif: mine.wif });
  w.read = (rawhex) => {
    const tx = Transaction.fromHex(rawhex, networks.verustest);
    const at = Object.fromEntries([I, mine.address].map((a) => [scriptOf(a), a]));
    return { txid: tx.getId(), from: tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex')), to: tx.outs.map((o) => [at[o.script.toString('hex')] ?? 'somebody else', o.value]), last: tx.expiryHeight };
  };
  const mine_ = () => {
    for (const is of w.sent.filter((s) => !s.isIn)) {
      is.isIn = true;
      w.coins = [...w.coins.filter((c) => !is.from.includes(c.txid)), ...is.to.map(([address, satoshis], vout) => ({ txid: is.txid, vout, satoshis, address, script: scriptOf(address), height: HEIGHT + 1 }))];
    }
  };
  w.client = {
    getUtxos: async () => { w.looks += 1; w.onLook?.(w.looks); return { address: 'RSomebodyElse', utxos: w.coins }; },
    getChainInfo: async () => ({ blockHeight: HEIGHT }),
    getIdentityRaw: async () => ({ data: { identity: { contentmultimap: {} } } }),
    broadcast: async (rawhex) => {
      w.log.push('sent');
      if (w.onSend) w.onSend();
      w.sent.push(w.read(rawhex));
      return { txid: w.sent.at(-1).txid };
    },
  };
  w.run = (o = {}) => bringOver({
    keys: { ...who, ...facts, key }, client: w.client, need: NEED, coin: 'VRSCTEST', network: 'verustest', say: (line) => w.said.push(line),
    hold: async () => { w.log.push('hold'); if (w.busy) return w.busy; w.onHold?.(); return { no: null, stamp: (txid) => { w.log.push(`stamp ${txid}`); w.stamped = txid; }, release: () => w.log.push('free') }; },
    settle: async () => { if (w.sent.some((s) => s.isIn && s.txid === w.stamped)) w.stamped = null; return w.stamped ? { txid: w.stamped } : null; },
    now: () => w.at, sleep: async (ms) => { w.at += ms; w.onSleep?.(); if (w.mines) mine_(); }, ...more, ...o,
  });
  w.few = (o = {}) => tooLittle({ keys: { ...who, ...facts, key }, client: w.client, need: NEED, coin: 'VRSCTEST', now: () => w.at, ...o });
  return w;
}

test('whether there is enough for an order is known before anybody agrees to it, and nothing is sent or held for that', async () => {
  const little = [plain(mine.address, 2e7)];
  for (const [w, says] of [
    [wallet(), null], [wallet({ coins: [plain(I, NEED)] }), null], [wallet({ coins: little }), /^Insufficient funds: this payment takes 0\.5251 VRSCTEST with the chain's fee, and nothing lies at i5/],
    [wallet({ coins: [], registeredAt: new Date(1_000_000_000_000 - 60_000).toISOString() }), null], // its starting money may be on its way, and the payment waits for it
    [wallet({ coins: [] }), /^Insufficient funds: .* nothing lies at/],
    // A sovagent that also sells pays with all that it has.
    [wallet({ role: null, coins: [plain(mine.address, 3e7), plain(I, 3e7)] }), null], [wallet({ role: null, coins: little }), /^Insufficient funds: this payment takes 0\.5251 VRSCTEST with the chain's fee, and its wallet has 0\.2 VRSCTEST that it can pay with\./],
    [wallet({ role: null, coins: [] }), /, and its wallet has nothing that it can pay with\./],
  ]) {
    const is = await w.few();
    if (says) { assert.match(is.message, says); assert.deepEqual([is.code, is.retryable], ['PAY_FAILED', undefined]); } else assert.equal(is, null);
    assert.deepEqual([w.log, w.sent], [[], []]);
  }
});

test('coins that another transaction of this wallet spends come back with the next block: until then it isn\'t told that it has too little', async () => {
  for (const role of ['buyer', null]) {
    const w = wallet({ role, coins: [] });
    const balance = (satoshis) => { w.client.getBalance = async () => ({ balances: [{ currency: 'VRSCTEST', satoshis }] }); }; // Junction41 counts such a coin until the block, and its list hasn't got it
    balance(1e8);
    assert.deepEqual(await w.few(), { code: 'PAY_PENDING', retryable: true, message: 'Your coins are waiting for the next block. Try again in a minute or two.' }, String(role));
    balance(NEED - 1);
    assert.equal((await w.few()).code, 'PAY_FAILED', `${role}: they wouldn't be enough then either`);
  }
});

test('before its first payment the money comes to its i-address, all but 0.02 for the chain\'s fees, and the payment waits until a block has it', async () => {
  const w = wallet();
  assert.equal(await w.run(), null, 'the payment can go on');
  const [{ txid, from, to, last }] = w.sent;
  assert.equal(w.sent.length, 1);
  assert.equal(from.length, 1);
  assert.deepEqual(to, [[I, 1e8 - STAYS - FEE], [mine.address, STAYS]]);
  assert.equal(last, HEIGHT + 60, 'it has a last block, as every payment');
  assert.deepEqual(w.log, ['hold', 'sent', `stamp ${txid}`, 'free'], 'it is noted before another payment may leave');
  assert.equal(w.stamped, null);
  assert.ok(w.said.join('\n').includes(`0.9799 VRSCTEST are on their way to ${I}, where it pays from: ${txid}`), w.said.join('\n'));
  // From now on there is nothing to do, and nobody is kept waiting.
  const { at } = w;
  assert.equal(await w.run(), null);
  assert.deepEqual([w.sent.length, w.at], [1, at]);
});

test('with the Verus node that signs it is the same payment', async (t) => {
  const w = wallet({ isFull: true, coins: [plain(mine.address, 7e7), plain(mine.address, 3e7)] });
  w.node = await nodeWallet(t, { height: () => HEIGHT, coins: () => w.coins, identities: () => [{ iAddress: I, identity: { primaryaddresses: [mine.address] }, prevOutput: { txid: 'ee'.repeat(32), vout: 0, scriptHex: '' }, registeredAt: 900, height: 900 }] });
  w.node.keys.set(mine.address, { signer: openLight().signerOf({ wif: mine.wif, network: 'verustest' }), at: 0 });
  w.node.from = 0;
  w.node.known = [mine.address, I];
  assert.equal(await w.run(), null);
  assert.deepEqual([w.sent[0].from.length, w.sent[0].to, w.sent[0].last], [2, [[I, 1e8 - STAYS - FEE], [mine.address, STAYS]], HEIGHT + 60]);
});

test('nothing moves where it isn\'t needed, for one that sells, or where it wouldn\'t be enough', async () => {
  const enough = wallet({ coins: [plain(mine.address, 1e8), plain(I, NEED)] });
  assert.equal(await enough.run(), null);
  const seller = wallet({ role: null });
  assert.equal(await seller.run(), null);
  assert.deepEqual([enough.sent, seller.sent, seller.looks], [[], [], 0]);

  const poor = wallet({ coins: [plain(mine.address, 1e8), plain(I, 1e7)] });
  await assert.rejects(poor.run({ need: 5e8 + FEE }), (e) => {
    assert.match(e.message, /Insufficient funds: this payment takes 5\.0001 VRSCTEST with the chain's fee/);
    assert.match(e.message, new RegExp(`0\\.1 VRSCTEST lie at ${I}, where it pays from, and 0\\.9799 more could come from the address of its key\\.`));
    return e.code === 'MONEY_TOO_LITTLE';
  });
  assert.deepEqual([poor.sent, poor.log], [[], []], 'the wallet wasn\'t even held');
  // Somebody who goes on by themselves knows of change that no block has yet, and Junction41 doesn't list it.
  assert.equal(await poor.run({ need: 5e8, isOnce: true }), null);

  const none = wallet({ coins: [plain(mine.address, STAYS)] });
  await assert.rejects(none.run(), /nothing lies at i5Wp\S+, where it pays from\. What was sent to this name a moment ago counts once a block has it\./);
  assert.deepEqual(none.sent, []);
});

test('a piece of money that holds another currency too stays where it is, and what lies at other addresses isn\'t its own', async () => {
  const other = generateKeypair('verustest').address;
  const w = wallet({ coins: [mixed(mine.address, 9e8), plain(mine.address, 1e8), plain(other, 9e8)] });
  assert.equal(await w.run(), null);
  assert.deepEqual(w.sent[0].to, [[I, 1e8 - STAYS - FEE], [mine.address, STAYS]]);
  const only = wallet({ coins: [mixed(mine.address, 9e8), mixed(I, 9e8)] });
  await assert.rejects(only.run(), (e) => {
    assert.match(e.message, /nothing lies at .* once a block has it\. 18 VRSCTEST stay where they are, in 2 pieces of money that hold another currency too/, 'somebody who sees 18 in a wallet reads why they don\'t count');
    return e.code === 'MONEY_TOO_LITTLE';
  });
  assert.deepEqual(only.sent, []);
  assert.equal(toBring([plain(mine.address, STAYS + FEE + 999)], mine.address), null, 'the network takes no output that is much smaller');
  assert.equal(toBring([plain(mine.address, STAYS + FEE + 1000)], mine.address).sats, 1000);
  const many = toBring(Array.from({ length: 60 }, () => plain(mine.address, 1e6)), mine.address);
  assert.deepEqual([many.utxos.length, many.sats], [50, 5e7 - STAYS - FEE], 'so many go into one transaction');
});

test('never beside another payment, and what lies there counts after the wallet is held', async () => {
  const w = wallet();
  for (const [no, waits, why] of [['locked', undefined, /leaving its wallet right now/], ['pending', { what: 'job 7', txid: 'ab'.repeat(32) }, /A payment for job 7 is on its way/], ['daemon-write-pending', undefined, /has just written/]]) {
    w.busy = { no, waits, release() {} };
    const is = await w.run();
    assert.deepEqual([is.ok, is.code, is.retryable], [false, 'PAY_PENDING', true], no);
    assert.match(is.message, why);
  }
  assert.deepEqual(w.sent, []);
  // Another program was faster.
  const late = wallet();
  late.onHold = () => { late.coins = [plain(I, 9e7), plain(mine.address, STAYS)]; };
  assert.equal(await late.run(), null);
  const gone = wallet();
  gone.onHold = () => { gone.coins = []; };
  await assert.rejects(gone.run(), { code: 'MONEY_TOO_LITTLE' });
  assert.deepEqual([late.sent, gone.sent, late.log.at(-1), gone.log.at(-1)], [[], [], 'free', 'free']);
});

test('whether it left isn\'t known: it is noted, so nothing else leaves; where the network refuses it, nothing is', async () => {
  const lost = wallet();
  lost.onSend = () => { throw Object.assign(new Error('gone'), { statusCode: 500, broadcastAmbiguous: true }); };
  await assert.rejects(lost.run(), /Whether the payment [0-9a-f]{64} of 0\.9799 VRSCTEST left isn't known/);
  assert.match(lost.log.join(), /^hold,sent,stamp [0-9a-f]{64},free$/);
  const refused = wallet();
  refused.onSend = () => { throw Object.assign(new Error('missing inputs'), { statusCode: 400, code: 'TX_REJECTED' }); };
  await assert.rejects(refused.run(), /The network didn't take a payment of 0\.9799 VRSCTEST/);
  assert.deepEqual(refused.log, ['hold', 'sent', 'free']);
});

test('where no block comes for some minutes it says so, and one that goes on by itself doesn\'t wait at all', async () => {
  const slow = wallet({ mines: false });
  const is = await slow.run();
  assert.deepEqual([is.ok, is.code, is.retryable, slow.at], [false, 'PAY_PENDING', true, 1_000_000_000_000 + 180_000]);
  assert.match(is.message, new RegExp(`no block has it yet.*${slow.sent[0].txid}`));
  const once = wallet({ mines: false });
  const now = await once.run({ isOnce: true });
  assert.deepEqual([now.code, now.retryable, once.at, once.sent.length], ['PAY_PENDING', true, 1_000_000_000_000, 1]);
  // Junction41 lists the coin, and doesn't say yet that the payment is in a block: the next payment would still be refused.
  const half = wallet({ more: { settle: async () => ({ txid: 'x' }) } });
  assert.equal((await half.run()).code, 'PAY_PENDING');
  // One failed look is no answer.
  const shaky = wallet();
  shaky.onLook = (n) => { if (n === 3) throw new Error('no'); };
  assert.equal(await shaky.run(), null);
});

test('a name that was registered just now waits for what Junction41 sends it, and an older one doesn\'t', async () => {
  const at = 1_000_000_000_000;
  const fresh = wallet({ coins: [], registeredAt: new Date(at - 60_000).toISOString() });
  let slept = 0;
  fresh.onSleep = () => { slept += 1; if (slept === 3) fresh.coins = [plain(mine.address, 1e8)]; };
  assert.equal(await fresh.run(), null);
  assert.equal(fresh.sent.length, 1);
  assert.match(fresh.said[0], new RegExp(`Waiting for the starting money that Junction41 sends to ${mine.address}`));
  for (const registeredAt of [undefined, new Date(at - 2 * 3600_000).toISOString()]) {
    const old = wallet({ coins: [], registeredAt });
    await assert.rejects(old.run(), { code: 'MONEY_TOO_LITTLE' });
    assert.equal(old.at, at);
  }
  const once = wallet({ coins: [], registeredAt: new Date(at).toISOString() });
  assert.equal(await once.run({ isOnce: true }), null);
  assert.equal(once.at, at);
});
