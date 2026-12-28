'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createConnection, canCheckOwner } = require('../src/node/connection');
const s = require('../src/node/settings');
const { daemon } = require('./helpers/node-daemon');

async function place(t, on = {}, o = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-con-'));
  const d = await daemon({ password: 'x', on });
  s.writeConf(root, 'verustest', d.port);
  const { password } = s.readLogin(root, 'verustest');
  await d.close();
  const is = await daemon({ password, on, port: d.port });
  t.after(async () => { await is.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { is, password, root, ask: createConnection({ root, network: 'verustest', ...o }) };
}
/** Everything that a caller could print of an error. */
const all = (e) => `${e.stack} ${JSON.stringify(e)} ${JSON.stringify(Object.getOwnPropertyNames(e).map((k) => String(e[k])))}`;

test('it asks, on a new connection each time', async (t) => {
  const { is, ask } = await place(t, { getblockhash: (h) => `hash ${h}` });
  assert.equal(await ask('getblockhash', [5]), 'hash 5');
  assert.equal(await ask('getblockhash', [6]), 'hash 6');
  assert.equal(is.connections, 2);
});

test('the port belongs to another user: the login doesn\'t leave', { skip: !canCheckOwner }, async (t) => {
  const { is, ask } = await place(t, { getinfo: {} }, { uid: process.getuid() + 1 });
  await assert.rejects(ask('getinfo'), { code: 'NODE_NOT_OURS', wasSent: false });
  assert.deepEqual(is.asked, [], 'not a byte reached it');
});

test('nobody is there, or no login', async (t) => {
  const { is, ask, root } = await place(t, { getinfo: {} });
  await is.close();
  await assert.rejects(ask('getinfo'), { code: 'NODE_AWAY', wasSent: false });
  fs.rmSync(s.confOf(root, 'verustest'));
  await assert.rejects(ask('getinfo'), { code: 'NODE_AWAY', wasSent: false });
});

test('starting, a wrong login, a no: each has its code', async (t) => {
  const no = (rpcCode, message) => () => { throw Object.assign(new Error(message), { rpcCode }); };
  const { ask, root } = await place(t, { getinfo: no(-28, 'Loading block index...'), getidentity: no(-5, 'Identity not found') });
  await assert.rejects(ask('getinfo'), { code: 'NODE_STARTING' });
  await assert.rejects(ask('getidentity', ['x@']), (e) => e.code === 'NODE_SAID_NO' && e.rpcCode === -5 && /Identity not found/.test(e.message));
  s.writeConf(root, 'verustest', s.readLogin(root, 'verustest').port, { isNew: true });
  await assert.rejects(ask('getinfo'), { code: 'NODE_LOGIN' });
});

test('no answer in time: it says that the question was sent, so nobody asks for a payment twice', async (t) => {
  const { is, ask } = await place(t, { getinfo: {} });
  is.slowMs = 2000;
  await assert.rejects(ask('getinfo', [], { timeoutMs: 100 }), { code: 'NODE_TIMEOUT', wasSent: true });
});

test('an answer that isn\'t one, or that never ends', async (t) => {
  const { is, ask } = await place(t, { getinfo: {} });
  for (const raw of ['', 'no', '[]', '{"error":null}', '7']) { is.raw = raw; await assert.rejects(ask('getinfo'), { code: 'NODE_ANSWER', wasSent: true }, raw); }
  is.raw = 'x'.repeat(3000);
  await assert.rejects(ask('getinfo', [], { maxBytes: 2000 }), { code: 'NODE_ANSWER' });
});

test('no error holds the login, a key, or what was asked', async (t) => {
  const wif = 'UuCh2f2yBnsTPHpQTFHN4RKz9ybbYrrKJbpwK9kEQbTcZhvWkc8b';
  const seed = 'secret-extended-key-main1qw8k2zyqqqqqqpq8k2zyqqqqqqpq8k2zyqqqqqqp';
  const text = 'a text that only the buyer may read';
  const { ask, password, is } = await place(t, { signmessage: (id, message) => { throw Object.assign(new Error(`bad ${id} ${message} ${wif} ${seed} ${password}`), { rpcCode: -3 }); } });
  const e = await ask('signmessage', ['me@', { message: text }]).catch((x) => x);
  for (const hidden of [password, wif, seed]) assert.ok(!all(e).includes(hidden), hidden.slice(0, 6));
  const nested = await ask('signmessage', ['me@', text]).catch((x) => x);
  assert.ok(!all(nested).includes(text));
  await is.close();
  assert.ok(!all(await ask('signmessage', ['me@', text]).catch((x) => x)).includes(password));
});

test('something that takes the connection and says nothing', async (t) => {
  const { is, ask } = await place(t, {});
  await is.close();
  const mute = net.createServer(() => {});
  await new Promise((r) => { mute.listen(is.port, '127.0.0.1', r); });
  t.after(() => mute.close());
  await assert.rejects(ask('getinfo', [], { timeoutMs: 100 }), { code: 'NODE_TIMEOUT' });
});
