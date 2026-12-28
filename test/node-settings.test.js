'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const s = require('../src/node/settings');

function place(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'node-set-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the login: random, only in the settings file, and that only for its owner', (t) => {
  const [a, b] = [place(t), place(t)];
  s.writeConf(a, 'verustest', 21001);
  s.writeConf(b, 'verustest', 21001);
  const [x, y] = [s.readLogin(a, 'verustest'), s.readLogin(b, 'verustest')];
  assert.match(x.password, /^[0-9a-f]{64}$/);
  assert.notEqual(x.password, y.password);
  assert.equal(x.port, 21001);
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.confOf(a, 'verustest')).mode & 0o777, 0o600);
  const args = s.argsOf(a, 'verustest').join(' ');
  assert.ok(!args.includes(x.password) && !args.includes('-rpcuser'), 'other users of the computer can read a command line');
  assert.ok(!JSON.stringify(s.envOf(a)).includes(x.password));
});

test('it stays the same at the next start, with another port, and is made anew when somebody spoiled it', (t) => {
  const root = place(t);
  s.writeConf(root, 'verus', 21001);
  const { password } = s.readLogin(root, 'verus');
  fs.appendFileSync(s.confOf(root, 'verus'), 'rpcallowip=0.0.0.0/0\nwalletbroadcast=1\n');
  s.writeConf(root, 'verus', 21002);
  assert.deepEqual([s.readLogin(root, 'verus').password, s.readLogin(root, 'verus').port], [password, 21002]);
  assert.doesNotMatch(fs.readFileSync(s.confOf(root, 'verus'), 'utf8'), /allowip|broadcast/, 'what was added is gone');
  fs.writeFileSync(s.confOf(root, 'verus'), 'rpcuser=me\nrpcpassword=short\nrpcport=1\n');
  s.writeConf(root, 'verus', 21002);
  assert.match(s.readLogin(root, 'verus').password, /^[0-9a-f]{64}$/);
  s.writeConf(root, 'verus', 21002, { isNew: true });
  assert.notEqual(s.readLogin(root, 'verus').password, password);
});

test('no login where there is none', (t) => {
  const root = place(t);
  assert.equal(s.readLogin(root, 'verustest'), null);
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(s.confOf(root, 'verustest'), 'rpcport=5\n');
  assert.equal(s.readLogin(root, 'verustest'), null);
});

test('what keeps it safe stands on its command line, where nothing in a file can undo it', (t) => {
  const root = place(t);
  for (const network of ['verustest', 'verus']) {
    const args = s.argsOf(root, network);
    for (const a of ['-mint=0', '-gen=0', '-walletbroadcast=0', '-txexpirydelta=60', '-listen=0', '-rpcbind=127.0.0.1', '-rpcallowip=127.0.0.1', `-datadir=${path.join(root, 'data')}`]) assert.ok(args.includes(a), a);
    assert.equal(args.includes('-testnet'), network === 'verustest');
  }
  assert.throws(() => s.argsOf(root, 'other'));
});

test('two folders have two names and two ports, one folder always the same', (t) => {
  const [a, b] = [place(t), place(t)];
  assert.notEqual(s.nameOf(a), s.nameOf(b));
  assert.equal(s.nameOf(a), s.nameOf(a));
  assert.match(s.nameOf(a), /^j41-verus-[0-9a-f]{8}$/);
  for (const at of [a, b]) assert.ok(s.firstPort(at) >= 21000 && s.firstPort(at) < 30000);
});

test('a port that somebody else has isn\'t taken', async (t) => {
  const root = place(t);
  const other = net.createServer();
  await new Promise((r) => { other.listen(s.firstPort(root), '127.0.0.1', r); });
  t.after(() => other.close());
  assert.equal(await s.freePort(root), s.firstPort(root) + 1);
});

test('it gets a home of its own, and nothing out of the environment of the dispatcher', (t) => {
  const root = place(t);
  process.env.J41_TEST_SECRET = 'hidden';
  t.after(() => { delete process.env.J41_TEST_SECRET; });
  const env = s.envOf(root);
  assert.equal(env.HOME, root);
  assert.ok(!('J41_TEST_SECRET' in env));
  assert.equal(s.paramsDir(root, 'linux'), path.join(root, '.zcash-params'));
  assert.equal(s.paramsDir(root, 'darwin'), path.join(root, 'Library', 'Application Support', 'ZcashParams'));
});

test('the note of a node: written whole, and a folder that was copied is known', (t) => {
  const root = place(t);
  assert.equal(s.readNote(root), null);
  s.writeNote(root, { version: 'v1.3.0-3', port: 21001 });
  s.writeNote(root, { isWanted: true });
  assert.deepEqual([s.readNote(root).version, s.readNote(root).isWanted, s.readNote(root).folder], ['v1.3.0-3', true, root]);
  const copy = `${root}-copy`;
  fs.cpSync(root, copy, { recursive: true });
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  assert.equal(s.isMoved(copy, s.readNote(copy)), true);
  assert.equal(s.isMoved(root, s.readNote(root)), false);
  fs.writeFileSync(path.join(root, 'node.json'), 'no');
  assert.throws(() => s.readNote(root), { code: 'NODE_NOTE' });
});
