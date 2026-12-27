'use strict';
/**
 * The key names through the real program (test/fixtures/write-driver.js): `keys move` to offers, with the wallet's own lock and stamp and
 * what a running dispatcher says, and the first write of a sovagent, which asks Junction41 which names it reads.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { Transaction, networks } = require('@bitgo/utxo-lib');
const { formOf, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { identityOfTx } = require('./helpers/real-identity');
const { homeOf, runWrites } = require('./helpers/write-run');

const formOfTx = (hex) => formOf(identityOfTx(hex).contentmultimap, 'verustest');
const at = (home, ...names) => path.join(home, '.j41', 'dispatcher', ...names);

/** A Junction41 that says which features it has; nothing else of it is asked for here. Gives its address. */
async function listing(t, features) {
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version: '1', features })); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
const ready = async (t) => ({ J41_API_URL: await listing(t, ['vdxf.key-names-v2', 'jobs.hire-v1']), MINES: '1' });

/** A dispatcher that is running, and answers every question on its socket with `answer`. */
async function running(t, home, answer) {
  fs.writeFileSync(at(home, 'dispatcher.pid'), String(process.pid));
  const server = net.createServer((c) => { c.on('error', () => {}); c.on('data', () => c.end(`${JSON.stringify(answer)}\n`)); });
  await new Promise((resolve) => { server.listen(at(home, 'control.sock'), resolve); });
  t.after(() => server.close());
}

test('keys move sends one transaction with the listings as offers and nothing under an old name, and leaves no file but the wallet\'s stamp', async (t) => {
  const home = homeOf(t);
  const env = await ready(t);
  const looked = await runWrites(home, ['keys', 'move', '--all', '--dry-run'], { env });
  assert.deepEqual([looked.code, looked.sent], [0, []], looked.said);
  assert.match(looked.said, /golden\.agentplatform@[^]*code-review {2}\{[^]*→ {2}agentplatform\.vrsctest::listing\.status[^]*"duskseek" can't be written as an offer: it doesn't say what a token of its model costs[^]*Nothing was sent/);

  const { code, said, sent } = await runWrites(home, ['keys', 'move', 'a', '--yes'], { env });
  assert.deepEqual([code, sent.length], [0, 1], said);
  assert.match(said, /✅ a: moved, and read back from the chain/);
  assert.equal(formOfTx(sent[0]), 'new');
  const offers = identityOfTx(sent[0]).contentmultimap[keyAddress('listing.offer', 'verustest')].map((hex) => JSON.parse(Buffer.from(hex, 'hex').toString()));
  assert.deepEqual(offers.map((o) => [o.id, o.price]), [['code-review', [{ currency: 'VRSCTEST', amount: '1.5' }]]]);
  const { txid, kind } = JSON.parse(fs.readFileSync(at(home, 'agents', 'a', 'wallet-pending.json'), 'utf8'));
  assert.deepEqual([txid, kind], [Transaction.fromHex(sent[0], networks.verustest).getId(), 'keys-move']);
  assert.equal(fs.existsSync(at(home, 'agents', 'a', 'keys-move.json')), false);

  // And again, on what stands there now.
  const again = await runWrites(home, ['keys', 'move', 'golden.agentplatform@'], { env: { ...env, HELD: JSON.stringify(identityOfTx(sent[0]).contentmultimap) } });
  assert.deepEqual([again.code, again.sent], [0, []]);
  assert.match(again.said, /✅ a: it has moved to offers already/);
});

test('one that only buys has no listing: --all leaves it out, and by its name it is refused', async (t) => {
  const home = homeOf(t);
  const env = await ready(t);
  const [seller, buyer] = [at(home, 'agents', 'a', 'keys.json'), at(home, 'agents', 'shop', 'keys.json')];
  fs.mkdirSync(path.dirname(buyer));
  // The same VerusID, which has listings to move: only its role keeps it.
  fs.writeFileSync(buyer, JSON.stringify({ ...JSON.parse(fs.readFileSync(seller, 'utf8')), role: 'buyer' }), { mode: 0o600 });
  const all = await runWrites(home, ['keys', 'move', '--all', '--yes'], { env });
  assert.deepEqual([all.code, all.sent.length], [0, 1], all.said);
  assert.match(all.said, /✅ a: moved/);
  assert.doesNotMatch(all.said, /shop/);
  const one = await runWrites(home, ['keys', 'move', 'shop', '--yes'], { env });
  assert.deepEqual([one.code, one.sent], [1, []], one.said);
  assert.match(one.said, /shop only buys/);
});

test('keys move sends nothing without the feature, without an answer, without a yes, or for a sovagent that isn\'t there', async (t) => {
  const home = homeOf(t);
  const env = await ready(t);
  const cases = [
    [['a', '--yes'], { ...env, J41_API_URL: await listing(t, ['vdxf.key-names-v2']) }, /doesn't read offers yet/],
    [['a', '--yes'], { MINES: '1' }, /doesn't read offers yet, or it didn't answer/],
    [['a'], env, /Nobody answered, so nothing was changed\. Without a terminal, pass --yes/],
    [['nobody', '--yes'], env, /No sovagent 'nobody' is registered here\. There are: a/],
    [[], env, /Usage: keys move/],
    [['a', '--all'], env, /Usage: keys move/],
  ];
  for (const [args, how, why] of cases) {
    const { code, said, sent } = await runWrites(home, ['keys', 'move', ...args], { env: how });
    assert.deepEqual([code, sent], [1, []], said);
    assert.match(said, why);
  }
});

test('keys move, killed while it waits for its block: the next run gets past its own lock and stamp, and sends the same transaction', async (t) => {
  const home = homeOf(t);
  const env = await ready(t);
  const first = await runWrites(home, ['keys', 'move', 'a', '--yes'], { env: { ...env, MINES: '' }, killAt: /Waiting for its block/ });
  assert.deepEqual([first.code, first.sent.length], ['SIGKILL', 1], first.said);
  assert.equal(fs.existsSync(at(home, 'agents', 'a', 'wallet-pending.json')), true);
  const next = await runWrites(home, ['keys', 'move', 'a'], { env });
  assert.equal(next.code, 0, next.said);
  assert.match(next.said, /a: its move was begun before[^]*✅ a: moved/);
  assert.deepEqual(next.sent, first.sent);
});

test('keys move waits its turn: a payment of this wallet, another command, and a dispatcher\'s own write', async (t) => {
  const env = await ready(t);
  const refused = async (home, why) => {
    const { code, said, sent } = await runWrites(home, ['keys', 'move', 'a', '--yes'], { env });
    assert.deepEqual([code, sent], [1, []], said);
    assert.match(said, why);
  };
  const paying = homeOf(t);
  const stamp = at(paying, 'agents', 'a', 'wallet-pending.json');
  fs.writeFileSync(stamp, JSON.stringify({ at: Date.now(), kind: 'hire-pay' }));
  await refused(paying, /a transaction of its wallet isn't in a block yet/);
  assert.equal(fs.existsSync(stamp), true);

  const locked = homeOf(t);
  const { publishExclusive, ownerToken } = require('../src/steal-gate');
  fs.mkdirSync(at(locked, 'refund-locks'), { recursive: true });
  assert.equal(publishExclusive(at(locked, 'refund-locks', 'wallet-a.lock'), ownerToken()), true);
  await refused(locked, /another command is using its wallet/);

  const old = homeOf(t);
  await running(t, old, { deadLettered: [], retrying: [], ackFailed: [], pendingWrites: [], knowsNewKeyNames: true }); // 2.41 and 2.42
  await refused(old, /is an older version, and wouldn't read what you sell any more\. Restart it first/);
  const starting = homeOf(t);
  await running(t, starting, { error: 'still starting' });
  await refused(starting, /can't say whether it reads offers \(still starting\)/);
  const writing = homeOf(t);
  await running(t, writing, { readsOffers: true, pendingWrites: [{ agentId: 'a', txid: 'ab', ageMs: 60_000 }] });
  await refused(writing, /wrote on its identity just now[^]*after 29 minutes at the latest/);
  const idle = homeOf(t);
  await running(t, idle, { readsOffers: true, pendingWrites: [{ agentId: 'b', txid: 'ab', ageMs: 60_000 }] });
  assert.equal((await runWrites(idle, ['keys', 'move', 'a', '--yes'], { env })).code, 0);
});

test('this dispatcher says on its socket that it knows the new names and reads offers', async () => {
  const { handleCommand } = require('../src/control');
  const { knowsNewKeyNames, readsOffers } = await handleCommand({ action: 'inbox' }, {}, {}, 0);
  assert.deepEqual([knowsNewKeyNames, readsOffers], [true, true]);
});

const FIRST = {
  'a new listing': ['function', 'publishVdxf'],
  activate: ['activate', 'a'],
  'profile fields, by the SDK': ['update-profile', 'a', '--profile-website', 'https://example.com'],
  'a screen of the dashboard': ['screen', 'batchActivateScreen:on', JSON.stringify({ selectedIds: [['a']], onChain: [true], confirm: [true] })],
};
for (const [what, args] of Object.entries(FIRST)) {
  test(`${what}, on an identity with none of our keys: the names that Junction41 reads`, async (t) => {
    const write = async (features) => {
      const home = homeOf(t);
      const { said, sent } = await runWrites(home, args, { env: { HELD: '{}', ...(features && { J41_API_URL: await listing(t, features) }) } });
      assert.equal(sent.length, 1, said);
      const plan = at(home, 'agents', 'a', 'vdxf-update.json');
      if (fs.existsSync(plan)) assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(plan, 'utf8'))).includes(VDXF_KEYS.agent.status), formOfTx(sent[0]) === 'before', 'the plan that is kept has the names that were written');
      return formOfTx(sent[0]);
    };
    assert.deepEqual([await write(['vdxf.key-names-v2']), await write(['vdxf.fields-v2']), await write(null)], ['new', 'before', 'before']);
  });
}
