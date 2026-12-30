'use strict';
/**
 * The first money of a VerusID that only buys, in the running dispatcher: a program's first purchase and its first contract are paid with what Junction41 sent to the address of its key.
 * Nothing waits for a block in there, and nobody is asked to do anything.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-first-money-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { generateKeypair } = require('../src/keygen');
const { newAgent } = require('../src/signer/session');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { createDoorScene } = require('./helpers/door-scene');
const { plain, scriptOf } = require('./helpers/mixed-coins');

const STAYS = 2_000_000;
/** What lies there, as Junction41 lists it: a payment counts once a block has it. `sent`: who got what, in the order in which it left. */
function purse(I, R, ...sats) {
  const p = { coins: sats.map((n) => plain(R, n)), sent: [], open: [] };
  p.takes = (rawhex) => {
    const tx = Transaction.fromHex(rawhex, networks.verustest);
    const at = { [scriptOf(I)]: I, [scriptOf(R)]: R };
    const is = { txid: tx.getId(), from: tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex')), to: tx.outs.map((o) => [at[o.script.toString('hex')] ?? 'somebody else', o.value]) };
    p.sent.push(is);
    p.open.push(is);
    return is.txid;
  };
  p.block = () => {
    for (const { txid, from, to } of p.open.splice(0)) {
      p.coins = [...p.coins.filter((c) => !from.includes(c.txid)), ...to.flatMap(([address, satoshis], vout) => (address === 'somebody else' ? [] : [{ ...plain(address, satoshis), txid, vout }]))];
    }
  };
  return p;
}

test('a program\'s first purchase: the money comes over, and the purchase goes on by itself', async (t) => {
  const x = await createDoorScene(t);
  const file = path.join(x.agentDir, 'keys.json');
  const keys = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...keys, role: 'buyer' }), { mode: 0o600 });
  const p = purse(keys.iAddress, x.me.address, 2e8);
  let seen = 0;
  x.front = ({ at }) => {
    if (at !== 'GET /v1/tx/utxos') return undefined;
    for (; seen < x.broadcasts.length; seen += 1) p.takes(x.broadcasts[seen]);
    const data = { address: x.me.address, utxos: p.coins };
    p.block();
    return { data };
  };
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const states = new Set();
  await x.until(async () => { const is = await x.get(id); if (is) states.add(`${is.state} ${is.reason ?? ''}`.trim()); return is?.state === 'delivered'; }, () => JSON.stringify([...states]));
  assert.ok(![...states].some((s) => /needs_owner|refused|not_enough_money/.test(s)), JSON.stringify([...states]));
  for (; seen < x.broadcasts.length; seen += 1) p.takes(x.broadcasts[seen]);
  assert.equal(p.sent.length, 2);
  assert.deepEqual(p.sent[0].to, [[keys.iAddress, 2e8 - STAYS - 10_000], [x.me.address, STAYS]]);
  assert.deepEqual([p.sent[1].from, p.sent[1].to.at(-1)], [[p.sent[0].txid], [keys.iAddress, 2e8 - STAYS - 20_000 - 1.05e8]]);
});

const I = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
/** A dispatcher with `id`, that only buys and whose 1 VRSCTEST lies at the address of its key. */
function dispatcherWith(id) {
  const cli = require('../src/cli.js');
  const me = generateKeypair('verustest');
  const dir = path.join(HOME, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ ...me, network: 'verustest', identity: `${id}.agentplatform@`, iAddress: I, role: 'buyer' }));
  const keys = cli.loadAgentKeys(id);
  const p = purse(I, me.address, 1e8);
  const agent = newAgent(keys.key, { apiUrl: 'https://api.example.test', network: 'verustest' });
  agent.login = async () => {};
  Object.assign(agent.client, {
    request: async (_, url) => { assert.match(url, /^\/v1\/tx\/utxos/); return { data: { address: me.address, utxos: p.coins } }; },
    getChainInfo: async () => ({ blockHeight: 1000 }), broadcast: async (rawhex) => ({ txid: p.takes(rawhex) }),
    getTxStatus: async (txid) => ({ txid, confirmations: p.open.some((o) => o.txid === txid) ? 0 : 1 }),
  });
  const agentInfo = { id, ...keys, key: keys.key };
  return { cli, me, p, agentInfo, client: agent.client, state: { agents: [agentInfo], agentSessions: new Map([[id, { agent, authedAt: Date.now() }]]) } };
}

test('a purchase looks again later, before its order and after it: nothing stands still until a block comes', async () => {
  const job = { id: 'job-1', payment: {} };
  for (const [id, stampsOf] of [['before', (tools, client) => tools.walletStamps('before', client)], ['after', (tools, client) => tools.jobPaymentParts(client, 'after', job, 0.5).stamps]]) {
    const { cli, p, client, state } = dispatcherWith(id);
    const out = await Promise.race([stampsOf(cli.doorPartsOf(state).tools, client).bring(5e7), new Promise((r) => { setTimeout(r, 4000, 'it waits').unref(); })]);
    assert.deepEqual([out.code, out.retryable, p.sent.length], ['PAY_PENDING', true, 1], `${id}: ${JSON.stringify(out)}`);
  }
});

test('a first contract waits until the money has come over, and is paid then', async () => {
  const { cli, me, p, agentInfo, state } = dispatcherWith('shop');
  const SELLER = 'RPnXXafTDpA1pNLSSjnqBh5ajURQXQ1hm3';
  const w = cli.agentContractWallet(state, agentInfo);
  const outputs = [{ address: SELLER, amount: 0.5 }, { address: SELLER, amount: 0.025 }];
  assert.equal(await w.pending(), null);
  assert.equal(await w.unconfirmed(), false);
  await assert.rejects(w.send(outputs), (e) => require('../src/inbox-deadletter').isFundingFailure(e) && /is on its way from the address of its key/.test(e.message));
  assert.deepEqual(p.sent.map((s) => s.to), [[[I, 1e8 - STAYS - 10_000], [me.address, STAYS]]]);
  assert.equal(await w.unconfirmed(), true, 'the contract isn\'t given up: it waits, as for change that no block has');
  assert.equal((await w.pending()).txid, p.sent[0].txid, 'and nothing else leaves meanwhile');
  p.block();
  assert.equal(await w.pending(), null);
  assert.equal(await w.unconfirmed(), false);
  assert.equal(await w.send(outputs), p.sent[1].txid);
  assert.deepEqual(p.sent[1].from, [p.sent[0].txid]);
});

test('more time that a program said yes to: with too little at the i-address its money comes over first, and it is paid later', async () => {
  const PAY = `R${'A'.repeat(33)}`;
  const FEE = `i${'B'.repeat(33)}`;
  const job = { id: 'job-1', jobHash: 'h', buyerVerusId: 'shop.agentplatform@', sellerVerusId: 'bob@', status: 'in_progress', serviceType: 'agent', amount: 1, payment: { address: PAY, platformFeeAddress: FEE, feeAmount: 0.05, verified: true } };
  const client = {
    getJob: async () => job, getExtensions: async () => [{ id: 'ext-1', jobId: job.id, amount: 0.4, status: 'approved', kind: 'extension', requester: job.buyerVerusId, agentTxid: null, feeTxid: null }],
    getAgentPaymentAddress: async () => ({ address: PAY }), payExtension: async () => assert.fail('nothing is paid yet'), getTxStatus: async () => ({ confirmations: 0 }),
  };
  const needed = [];
  const tools = {
    ownNode: () => null, resolveWalletPending: async () => null, payeeFor: () => async (j) => ({ ok: true, job: j, text: 'the seller', keep: () => {} }),
    walletStamps: (id, its) => ({
      load: () => null, save: () => {}, clear: () => {}, lockPath: path.join(HOME, 'shop.lock'),
      ...(its === client && { bring: async (sats) => { needed.push([id, sats]); return { ok: false, code: 'PAY_PENDING', retryable: true, message: 'It is on its way.' }; } }),
    }),
  };
  const payMore = require('../src/door/pay-more').createPayMore({ tools, notesDir: path.join(HOME, 'notes') });
  const agent = { client, sendMultiPayment: async () => assert.fail('nothing leaves beside it') };
  const out = await payMore({ what: 'extension', hire: { agent, client, keys: { identity: 'shop.agentplatform@', iAddress: 'iShop', address: 'Rshop' } }, buyerAgentId: 'shop', jobId: job.id, amount: '0.4', extensionId: 'ext-1' });
  assert.deepEqual([out.ok, out.code, out.retryable], [false, 'PAY_PENDING', true], JSON.stringify(out));
  assert.deepEqual(needed, [['shop', 42_000_000]]);
});
