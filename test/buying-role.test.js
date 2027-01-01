'use strict';
/**
 * A VerusID that only buys (role `buyer` in its keys.json): it pays from its i-address and leaves the change there, so that its owner gets the
 * money back with it, and nothing of this program takes it for one that sells.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-buying-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const utxolib = require('@bitgo/utxo-lib');
const { createDoor } = require('../src/signer');
const { newAgent } = require('../src/signer/session');
const { permitFor } = require('../src/signer/permits');
const { isBuyer } = require('../src/buying/role');
const { reasonOf } = require('../src/door/codes');
const { isFundingFailure } = require('../src/inbox-deadletter');
const g = require('./helpers/signing-goldens');
const { mixed } = require('./helpers/mixed-coins');

const ID = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
const SELLER = 'RPnXXafTDpA1pNLSSjnqBh5ajURQXQ1hm3';
/** The 20 bytes of an address, which stand in every output to it. */
const hashOf = (address) => utxolib.address.fromBase58Check(address).hash.toString('hex');
const agentsDir = path.join(HOME, 'agents');
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

/** One sovagent on this computer, with 3 coins at its i-address and 5 at its key's own, as Junction41 lists them. Gives its session and what went out. */
function world(id, facts, { coins = [[ID, '77', 3], [g.GOLDEN_ADDRESS, '88', 5]] } = {}) {
  fs.mkdirSync(path.join(agentsDir, id), { recursive: true });
  fs.writeFileSync(path.join(agentsDir, id, 'keys.json'), JSON.stringify({ wif: g.goldenWif(), address: g.GOLDEN_ADDRESS, network: 'verustest', identity: `${id}.agentplatform@`, iAddress: ID, ...facts }));
  const keys = createDoor({ agentsDir, network: 'verustest' }).load(id);
  const agent = newAgent(keys.key, { apiUrl: 'https://api.example.test', network: 'verustest' });
  const sent = [];
  agent.login = async () => {};
  Object.assign(agent.client, {
    request: async (_, url) => { assert.match(url, /^\/v1\/tx\/utxos/); return { data: { utxos: coins.map(([address, tx, n]) => ({ txid: tx.repeat(32), vout: 0, satoshis: n * 1e8, height: 10, address })) } }; },
    getChainInfo: async () => ({ blockHeight: 1000 }),
    broadcast: async (rawhex) => { const tx = utxolib.Transaction.fromHex(rawhex, utxolib.networks.verustest); sent.push(tx); return { txid: tx.getId() }; },
  });
  const pay = async (amount) => {
    const outputs = [{ address: SELLER, amount }];
    permitFor(agent, { by: 'typed', purpose: 'hire', outputs });
    return agent.sendMultiPayment(outputs);
  };
  return { keys, agent, sent, pay };
}
const from = (tx) => tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex'));
const holds = (out, address) => out.script.toString('hex').includes(hashOf(address));

test('a buyer pays from its i-address, and what is left stays there, payment after payment', async () => {
  const { sent, pay } = world('shop', { role: 'buyer' });
  await pay(1);
  await pay(0.5);
  assert.deepEqual(from(sent[0]), ['77'.repeat(32)]);
  assert.deepEqual(from(sent[1]), [sent[0].getId()], 'the change of the first one');
  for (const tx of sent) assert.deepEqual(tx.outs.map((o) => [holds(o, SELLER), holds(o, ID)]), [[true, false], [false, true]]);
  await assert.rejects(pay(4), /nsufficient/, 'the coins at its key\'s own address stay where they are');
  assert.equal(sent.length, 2);
});

test('what was signed here and may still go through is left alone by one that buys too: no purchase of a program and no helper is paid with it', async (t) => {
  const { sent, pay } = world('shop', { role: 'buyer' });
  await pay(1); // spends the coin 77, and stands for a refund that waits for its ten blocks, or a payment on its way
  const locks = path.join(HOME, '.j41', 'dispatcher', 'refund-locks');
  fs.mkdirSync(locks, { recursive: true });
  t.after(() => fs.rmSync(locks, { recursive: true, force: true }));
  fs.writeFileSync(path.join(locks, 'job-1.kept.json'), JSON.stringify({ v: 1, state: 'sent', txid: sent[0].getId(), at: Date.now(), rawhex: sent[0].toHex() }));
  const again = world('shop-2', { role: 'buyer' }, { coins: [[ID, '77', 3], [ID, '99', 2]] });
  await again.pay(1);
  assert.deepEqual(from(again.sent[0]), ['99'.repeat(32)]);
  const alone = world('shop-3', { role: 'buyer' }, { coins: [[ID, '77', 3]] });
  await assert.rejects(alone.pay(1), /nsufficient|[Nn]o (?:coins|UTXO)/i);
  assert.deepEqual(alone.sent, []);
});

test('one payment to a single address, as a refund: the same', async () => {
  const { agent, sent } = world('shop', { role: 'buyer' });
  permitFor(agent, { by: 'typed', purpose: 'refund', outputs: [{ address: SELLER, amount: 1 }] });
  await agent.sendCurrency(SELLER, 1);
  assert.deepEqual(from(sent[0]), ['77'.repeat(32)]);
  assert.ok(holds(sent[0].outs[1], ID));
});

test('a sovagent that sells pays as ever', async () => {
  const { sent, pay } = world('agent-1', {});
  await pay(6);
  assert.equal(from(sent[0]).length, 2, 'from both addresses');
  assert.ok(holds(sent[0].outs[1], g.GOLDEN_ADDRESS));
});

test('its key builds nothing that leaves the rest at the key\'s own address, or takes the money there', async () => {
  const { keys } = world('shop', { role: 'buyer' });
  const outputs = [{ address: SELLER, amount: 1 }];
  keys.key.permit({ by: 'typed', purpose: 'hire', outputs });
  await assert.rejects(keys.key.buildMultiPayment({ outputs, changeAddress: g.GOLDEN_ADDRESS, utxos: [] }), { code: 'NO_PERMIT' });
  await assert.rejects(keys.key.buildPayment({ toAddress: g.GOLDEN_ADDRESS, amount: 1, changeAddress: ID, utxos: [] }), { code: 'NO_PERMIT' });
});

test('too little to pay with is said with the address where it lies, and in words that every caller knows', async () => {
  for (const [coins, what] of [[[[g.GOLDEN_ADDRESS, '88', 5]], ' Nothing was sent.'], [[[ID, '77', 1]], '']]) {
    const { pay, sent } = world('shop', { role: 'buyer' }, { coins });
    await assert.rejects(pay(2), (e) => {
      assert.equal(e.message, `Insufficient funds: too little lies at ${ID}, where it pays from. What was sent to this name a moment ago counts once a block has it.${what}`);
      return isFundingFailure(e) && reasonOf({ message: e.message }) === 'not_enough_money';
    });
    assert.deepEqual(sent, []);
  }
  const both = world('shop', { role: 'buyer' });
  both.agent.client.request = async () => ({ data: { utxos: [mixed(ID, 9e8)] } });
  await assert.rejects(both.pay(2), /^Error: Insufficient funds: too little lies at \S+, where it pays from\. What was sent .* once a block has it\. Another 900000000 satoshis lie in 1 output that holds another currency too/);
  const { agent } = world('shop', { role: 'buyer' });
  await assert.rejects(agent.sendMultiPayment([{ address: SELLER, amount: 1 }]), { code: 'NO_PERMIT' }, 'any other reason stays as it is');
});

test('a buyer that has no VerusID yet pays nothing', async () => {
  const { sent, pay } = world('new', { role: 'buyer', iAddress: undefined });
  await assert.rejects(pay(1), { code: 'BUYER_NO_NAME' });
  assert.equal(sent.length, 0);
});

test('nothing of the running dispatcher moves its coins to its key\'s address, and no command does', async (t) => {
  const cli = require('../src/cli.js');
  const { keys, agent, sent } = world('shop', { role: 'buyer' });
  const seller = world('agent-1', {});
  for (const w of [{ agent }, seller]) Object.assign(w.agent.client, { getUtxos: async () => ({ address: g.GOLDEN_ADDRESS, utxos: [{ txid: '77'.repeat(32), vout: 0, satoshis: 3e8, height: 10, address: ID }] }) });
  const state = { agents: [{ id: 'shop', ...keys, key: keys.key }, { id: 'agent-1', ...seller.keys, key: seller.keys.key }], _agentErrors: new Map(), _feeSweepPending: new Map(), _feeTankLast: new Map(), feeSweep: { floorWrites: 100 } };
  state.agentSessions = new Map([['shop', { agent, authedAt: Date.now() }], ['agent-1', { agent: seller.agent, authedAt: Date.now() }]]);
  const said = [];
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  await cli.checkFeeTanks(state);
  assert.deepEqual([sent.length, seller.sent.length], [0, 1], said.join('\n'));
  assert.deepEqual([state._feeTankLast.get('shop').reason, state._feeTankLast.get('shop').writes], ['buyer', 0], 'an empty wallet for fees is still noted');
  for (const [who, how] of [['shop', {}], [undefined, { all: true }]]) {
    const { results } = await cli.walletSweep(state, who, { yes: true, daemon: { running: false }, ...how });
    assert.ok(!results.some((r) => r.agentId === 'shop' || r.id === 'shop'), JSON.stringify(results));
  }
  assert.ok(said.some((line) => /shop only buys/.test(line)));
  assert.equal(sent.length, 0);
});

test('who is a buyer', () => {
  assert.deepEqual([isBuyer({ role: 'buyer' }), isBuyer({ role: 'seller' }), isBuyer({}), isBuyer(null)], [true, false, false, false]);
});
