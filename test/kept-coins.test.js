'use strict';
/**
 * A refund or a payment that was signed here and may still go through needs its coins (src/kept-coins.js). Nothing else of the dispatcher takes one: a payment, a
 * sweep and a write in light choose from the client's list, and the Verus node, which picks by itself for a write, is told and looked at.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-kept-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const DIR = path.join(HOME, '.j41', 'dispatcher');

const { DEAD_AFTER_BLOCKS } = require('../src/payment-expiry');
const { keptWords } = require('../src/kept-coins');
const { coinsOf } = require('../src/tx-coins');
const { fullKey } = require('../src/signer/full');
const { lightKey } = require('../src/signer/light');
const { openLight } = require('../src/signer/light-package');
const { newAgent } = require('../src/signer/session');
const { plainScript } = require('../src/signer/ask-node');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { nodeWallet } = require('./helpers/node-wallet');
const { realIdentityData, testKey } = require('./helpers/real-identity');

const HEIGHT = 5000;
const LAST = HEIGHT + 60;
const [BIG, SMALL] = ['a1'.repeat(32), 'b2'.repeat(32)];
const SOMEBODY = testKey().address;
const VALUE = { [BIG]: 300_000_000, [SMALL]: 100_000_000 };
const mine = testKey();
const holder = openLight().signerOf({ wif: mine.wif, network: 'verustest' });
const coin = (txid) => ({ txid, vout: 1, satoshis: VALUE[txid], address: mine.address, script: plainScript(mine.address), height: 4000 });
const spends = (hex) => coinsOf(hex);
const at = (txid) => `${txid}:1`;

/** A payment of ours that spends this coin, signed. */
const signed = async (txid, last = LAST) => (await holder.buildMultiPayment({ outputs: [{ address: SOMEBODY, amount: 0.5 }], utxos: [coin(txid)], changeAddress: mine.address, fee: 10_000, expiryHeight: last })).rawhex;

const put = (name, what, ageMs = 0) => {
  const file = path.join(DIR, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof what === 'string' ? what : JSON.stringify(what));
  if (ageMs) fs.utimesSync(file, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
};
const MARKER = 'refund-locks/job-1.inflight.json';
const KEPT = 'refund-locks/job-1.kept.json';
const note = (rawhex, more = {}) => ({ v: 1, state: 'sending', txid: 'c3'.repeat(32), at: Date.now(), rawhex, expiryHeight: LAST, ...more });

/** A session of a sovagent with these coins. `height`: Junction41's, or null where it doesn't say. */
async function place(t, { full = false, coins = [BIG, SMALL], height = HEIGHT, data } = {}) {
  fs.rmSync(DIR, { recursive: true, force: true });
  const p = { asked: [], height };
  const server = http.createServer((q, r) => {
    p.asked.push(q.url);
    const its = { '/v1/tx/utxos': () => ({ address: mine.address, utxos: coins.map(coin), count: coins.length }), '/v1/tx/info': () => (p.height === null ? null : { blockHeight: p.height, height: p.height }) }[q.url]?.();
    r.writeHead(its ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(its ? { data: its } : { error: { code: 'NOT_FOUND', message: 'not here' } }));
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const who = { id: 'seller', network: 'verustest', address: mine.address, publicKey: holder.publicKey, iAddress: 'iA3q9BqLFSWCSQb9SMqZ7Xpqcx7zZX9vLE', identity: 'tester@' };
  if (full) {
    p.node = await nodeWallet(t, { height: () => p.nodeHeight ?? HEIGHT, coins: () => coins.map(coin), identities: () => (data ? [{ iAddress: p.iAddress, identity: data.identity, prevOutput: data.prevOutput, registeredAt: 100, height: 100 }] : []) });
    p.node.keys.set(mine.address, { signer: holder, at: 0 });
    p.node.from = 0;
  }
  p.key = full ? fullKey({ ...who, node: () => ({ call: p.node.call }) }) : lightKey({ ...who, wif: mine.wif });
  p.agent = newAgent(p.key, { apiUrl: `http://127.0.0.1:${server.address().port}` });
  p.left = async () => (await p.agent.client.getUtxos()).utxos.map((u) => u.txid);
  return p;
}

test('what a signed refund or payment spends isn\'t in the list that anything else chooses from, in light and in full', async (t) => {
  for (const full of [false, true]) {
    const p = await place(t, { full });
    assert.deepEqual(await p.left(), [BIG, SMALL]);
    assert.ok(!p.asked.includes('/v1/tx/info'), 'nothing is kept, so nobody is asked how far the chain is');
    const [big, small] = [await signed(BIG), await signed(SMALL)];
    for (const [what, name, kept] of [
      ['a refund', MARKER, { jobId: 'job-1', at: 1, rawhex: big, expiryHeight: LAST }],
      ['a refund that counts already, until it is deep enough', KEPT, { jobId: 'job-1', at: 1, rawhex: big, expiryHeight: LAST, countedAt: 2 }],
      ['a hire', 'payments/job-1.json', note(big)],
      ['more time', 'payments/extensions-job-1/ext-1.json', note(big)],
      ['a rework', 'payments/rework-job-1/ext-1.json', note(big)],
      ['a refund of an owner', 'hosted-refunds.json', { 'dispute:job-1:1': { jobId: 'job-1', txid: 'c3'.repeat(32), rawhex: big, to: SOMEBODY, amount: 1 } }],
    ]) {
      put(name, kept);
      assert.deepEqual(await p.left(), [SMALL], what);
      put('payments/job-2.json', note(small));
      assert.deepEqual(await p.left(), [], `${what}, and a payment`);
      fs.rmSync(DIR, { recursive: true });
      assert.deepEqual(await p.left(), [BIG, SMALL], 'it is read at each question');
    }
  }
});

test('a coin is free again once the one that was signed can\'t be mined any more', async (t) => {
  for (const full of [false, true]) {
    const p = await place(t, { full });
    const rawhex = await signed(BIG);
    const far = (h) => { if (full) p.nodeHeight = h; else p.height = h; };
    if (full) p.height = LAST + 1000; // in full only our own node says how far the chain is
    for (const more of [{ expiryHeight: LAST }, {}]) { // it is read from the transaction itself
      put(MARKER, { jobId: 'job-1', rawhex, ...more });
      far(LAST + DEAD_AFTER_BLOCKS - 1);
      assert.deepEqual(await p.left(), [SMALL]);
      far(LAST + DEAD_AFTER_BLOCKS);
      assert.deepEqual(await p.left(), [BIG, SMALL]);
    }
    far(HEIGHT);
    put(MARKER, { jobId: 'job-1', rawhex, isOver: true });
    assert.deepEqual(await p.left(), [BIG, SMALL], 'the marker says so itself');
  }
  const silent = await place(t, { height: null });
  put(MARKER, { jobId: 'job-1', rawhex: await signed(BIG) });
  assert.deepEqual(await silent.left(), [SMALL], 'nobody says how far the chain is: it stays kept');
});

test('files that say nothing of a signed transaction, or can\'t be read, hold nothing up', async (t) => {
  const p = await place(t);
  put(MARKER, { jobId: 'job-1', at: 1 });
  put('refund-locks/job-2.inflight.json', '{"half');
  put('refund-locks/job-3.lock', 'x');
  put('payments/job-1.json', note(undefined, { state: 'building' }));
  put('payments/job-2.json', note('zz'));
  put('hosted-refunds.json', 'null');
  assert.deepEqual(await p.left(), [BIG, SMALL]);
  put('payments/job-3.json', note(await signed(BIG)), 25 * 3600_000);
  assert.deepEqual(await p.left(), [BIG, SMALL], 'a day later no block takes it any more');
});

test('a payment out of a session doesn\'t take a kept coin, and says so where the others don\'t do', async (t) => {
  for (const full of [false, true]) {
    const p = await place(t, { full });
    put(MARKER, { jobId: 'job-1', rawhex: await signed(BIG) });
    const { utxos } = await p.agent.client.getUtxos();
    const pay = (amount) => { p.key.permit({ by: 'typed', purpose: 'refund', outputs: [{ address: SOMEBODY, amount }] }); return p.key.buildPayment({ toAddress: SOMEBODY, amount, utxos, expiryHeight: LAST }); };
    assert.deepEqual(spends((await pay(0.4)).rawhex), [at(SMALL)]);
    await assert.rejects(pay(2), /[Ii]nsufficient/);
    assert.match(keptWords(utxos, 'VRSCTEST'), /^3 VRSCTEST more .*refund or a payment/);
  }
  assert.equal(keptWords([], 'VRSCTEST'), '');
});

/** A sovagent whose own node signs, with its identity on the chain. */
async function writer(t, o = {}) {
  const data = realIdentityData({}, mine);
  const { getIdentityAddress } = Object.getPrototypeOf(require('../src/verus-primitives').Identity.fromJson(data.identity));
  const iAddress = getIdentityAddress.call(require('../src/verus-primitives').Identity.fromJson(data.identity));
  const p = await place(t, { full: true, data, ...o });
  p.iAddress = iAddress;
  p.write = async (utxos) => p.key.buildIdentityUpdate({ identityData: data, iAddress, utxos: utxos ?? (await p.agent.client.getUtxos()).utxos, vdxfAdditions: {}, expiryHeight: LAST });
  return p;
}

test('full: the node picks for a write by itself, and never the coin of a refund, also after it was started again', async (t) => {
  const p = await writer(t);
  assert.ok(spends(await p.write()).includes(at(BIG)), 'left alone it takes the biggest');
  const rawhex = await signed(BIG);
  put(MARKER, { jobId: 'job-1', rawhex });
  for (const what of ['kept', 'and after the node forgot what it was told']) {
    const its = spends(await p.write());
    assert.ok(its.includes(at(SMALL)) && !its.includes(at(BIG)), what);
    assert.deepEqual([...p.node.locked], [at(BIG)]);
    p.node.locked.clear();
  }
  await p.write();
  fs.renameSync(path.join(DIR, MARKER), path.join(DIR, KEPT)); // it counts, and its block can still be replaced
  assert.ok(!spends(await p.write()).includes(at(BIG)));
  fs.rmSync(path.join(DIR, KEPT));
  assert.ok(spends(await p.write()).includes(at(BIG)), 'the refund is through or over: its coin is free, and the node hears that too');
  assert.deepEqual([...p.node.locked], []);
});

test('a refund that counts loses its block, and the nodes lose the transaction: a write on the VerusID leaves its coin alone, and the same one goes out again', async (t) => {
  const cli = require('../src/cli.js');
  const { fits } = require('./helpers/refund-fits');
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, () => {});
  for (const full of [true, false]) {
    const p = await writer(t, { full });
    fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: SOMEBODY, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
    const rawhex = await signed(BIG);
    const txid = Transaction.fromHex(rawhex, networks.verustest).getId();
    let deep = 1; // null: no node knows it
    const w = { signed: 0, sentAgain: [], told: 0 };
    const none = (code, more) => { throw Object.assign(new Error('unknown'), { code, ...more }); };
    const state = fits({
      agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iAgentSelf', address: 'RAgentSelf', ...(full && { key: { ownNode: { call: async () => (deep === null ? none('NODE_SAID_NO', { rpcCode: -5 }) : { txid, blockhash: 'aa', confirmations: deep }) } } }) }], agentSessions: new Map(),
      _testAgentSession: {
        sendCurrency: async (_to, _amount, { onBuilt }) => { w.signed += 1; await onBuilt(txid, { rawhex, expiryHeight: LAST }); return txid; },
        client: { sendChatMessage: async () => { w.told += 1; }, getTxStatus: async () => (deep === null ? none('TX_NOT_FOUND', { statusCode: 404 }) : { txid, confirmations: deep, orphaned: false }), broadcast: async (hex) => { w.sentAgain.push(hex); return { txid }; } },
      },
    }, { addresses: [SOMEBODY] });
    const { getTransaction } = state.chainSource;
    state.chainSource.getTransaction = async (id) => (id !== txid ? getTransaction(id) : deep === null ? null : { txid, blockhash: 'aa', confirmations: deep });
    cli._resetDispatcherRateLimit(false);
    cli.updatePendingRefunds((m) => { m['job-1'] = { status: 'approved', agentInfoId: 'agent-1', buyerAddress: SOMEBODY, orphan: { currency: 'VRSCTEST', jobAmount: 1 }, refundAmount: 0.5, refundPercent: 50 }; });
    await cli.drainPendingRefunds(state);
    assert.deepEqual([w.signed, cli.loadRefundedJobs().has('job-1'), cli.readRefundInflight('job-1')], [1, true, null], 'it counts');
    deep = null;
    const its = spends(await p.write());
    assert.ok(its.includes(at(SMALL)) && !its.includes(at(BIG)), 'the write in between');
    await cli.drainPendingRefunds(state);
    assert.deepEqual([w.signed, w.sentAgain, w.told], [1, [rawhex], 1]);
    assert.ok(!spends(await p.write()).includes(at(BIG)));
    deep = DEAD_AFTER_BLOCKS;
    await cli.drainPendingRefunds(state);
    assert.deepEqual([w.signed, w.sentAgain.length, fs.existsSync(path.join(DIR, KEPT))], [1, 1, false]);
  }
});

test('full: a write that takes a kept coin all the same isn\'t given out', async (t) => {
  const p = await writer(t);
  put(MARKER, { jobId: 'job-1', rawhex: await signed(BIG) });
  p.node.answers.lockunspent = () => true; // it says yes, and does nothing
  await assert.rejects(p.write(), { code: 'IDENTITY_WRITE_REFUSED', message: /refund or a payment/ });
  assert.ok(!p.node.methods().includes('signrawtransaction'));
});

test('a write that has only a kept coin to pay with: nothing is written, and the words don\'t ask for more money', async (t) => {
  const p = await writer(t, { coins: [BIG] });
  put(MARKER, { jobId: 'job-1', rawhex: await signed(BIG) });
  const why = await p.write().catch((e) => e);
  assert.match(why.message, /3 VRSCTEST more .*refund or a payment that was signed here before/);
  assert.ok(require('../src/inbox-deadletter').isFundingFailure(why), 'it is tried again, and nothing is wrong with what was to be written');
  assert.ok(!p.node.methods().includes('updateidentity'));
});

test('a listing that can\'t be written for want of money says that what lies there is needed', async (t) => {
  const { writeIdentityUpdate } = require('../src/onchain-listing');
  const p = await place(t, { coins: [BIG] });
  p.agent.client.getIdentityRaw = async () => ({ data: realIdentityData({}, mine) });
  const write = () => writeIdentityUpdate({ client: p.agent.client, key: p.key, plan: () => ({ ok: true, vdxfAdditions: { x: [] } }), expiryForIdentity: () => LAST });
  put(MARKER, { jobId: 'job-1', rawhex: await signed(BIG) });
  const needed = { code: 'NO_UTXOS', message: /3 VRSCTEST more .* needs them\. .*Nothing was written\.$/ };
  await assert.rejects(write(), needed);
  p.agent.client.getBalance = async () => ({ balances: [{ currency: 'VRSCTEST', satoshis: 3e8 }] });
  await assert.rejects(write(), needed, 'they lie there, so they don\'t wait for a block');
  p.agent.client.getBalance = async () => ({ balances: [{ currency: 'VRSCTEST', satoshis: 5e8 }] });
  await assert.rejects(write(), { code: 'COINS_WAIT_FOR_BLOCK' }, 'two more do');
});

test('full: a payment in the place of one that is over may spend its coin, which the node was told to keep', async (t) => {
  const p = await writer(t);
  put('payments/job-1.json', note(await signed(BIG)));
  await p.write();
  assert.deepEqual([...p.node.locked], [at(BIG)]);
  put('payments/job-1.json', note(undefined, { coins: [at(BIG)] })); // dead: the note has its coins, and no transaction
  const { utxos } = await p.agent.client.getUtxos();
  const outputs = [{ address: SOMEBODY, amount: 0.5 }];
  p.key.permit({ by: 'typed', purpose: 'hire', outputs });
  const { rawhex, expiryHeight } = await p.key.buildMultiPayment({ outputs, utxos, spendOneOf: [{ txid: BIG, vout: 1 }], changeAddress: mine.address, expiryHeight: LAST });
  assert.deepEqual(spends(rawhex), [at(BIG)]);
  assert.equal(expiryHeight, Transaction.fromHex(rawhex, networks.verustest).expiryHeight);
});
