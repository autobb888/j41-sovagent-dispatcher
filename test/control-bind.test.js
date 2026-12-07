'use strict';
// Fix round 4, F1: one dispatcher per ~/.j41 from its first second. `start` used to probe
// control.sock, then spend minutes (capability loads, the boot refund drain, crash recovery) before
// it bound the socket: a second daemon started in that window passed the probe too. The socket is
// now bound where the probe was, under a short exclusive lock, and answers "dispatcher is starting"
// until its handlers are attached. Every socket here is a real one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ctlbind-home-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SRC = path.join(__dirname, '..', 'src');
const control = require('../src/control');
const sg = require('../src/steal-gate');

const quietLog = console.log;
console.log = () => {};
test.after(() => { console.log = quietLog; });

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ctlbind-'));
// A bind that should be refused but was not would leave a listening server behind, and the test
// process would never exit: every bind made here is closed when the file ends.
const opened = [];
const realBind = control.bindControlSocket;
const bind = async (...args) => {
  const r = await realBind(...args);
  if (r && r.ok) opened.push(r.server);
  return r;
};
test.after(() => { for (const s of opened) { try { control.stopControlServer(s); } catch { /* closed */ } } });

const closeServer = (s) => new Promise((r) => s.close(r));

/** One line to a real socket, one line back. */
function ask(socketPath, line) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socketPath, () => c.write(`${line}\n`));
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i !== -1) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); }
    });
    c.on('error', reject);
    // A server that never answers must fail the test, not hang the file.
    const t = setTimeout(() => { c.destroy(); reject(new Error(`no answer from ${socketPath} within 5 s`)); }, 5000);
    c.on('close', () => clearTimeout(t));
  });
}

function liveListener(socketPath) {
  return new Promise((resolve) => {
    const s = net.createServer((c) => c.on('data', () => c.write('{"who":"the first daemon"}\n')).on('error', () => {}));
    s.listen(socketPath, () => resolve(s));
  });
}

/** A socket file a killed process left: nobody listens on it. */
async function deadSocket(socketPath) {
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => child.stdout.once('data', r));
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  assert.ok(fs.existsSync(socketPath));
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const fakeState = () => ({ agents: [], active: new Map(), available: [], queue: [], seen: new Set() });

test('F1: a bound socket answers "dispatcher is starting" until its handlers are attached; then it serves', async () => {
  const sock = path.join(tmp(), 'control.sock');
  const r = await bind({ socketPath: sock });
  assert.equal(r.ok, true, JSON.stringify(r));
  try {
    assert.equal(r.server.listening, true);
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600, 'owner only');
    assert.equal(fs.existsSync(`${sock}.lock`), false, 'the bind lock is released');
    assert.deepEqual(await ask(sock, '{"action":"status"}'), { error: 'dispatcher is starting' });
    assert.deepEqual(await ask(sock, '{"action":"shutdown"}'), { error: 'dispatcher is starting' });
    assert.deepEqual(await ask(sock, 'not json'), { error: 'dispatcher is starting' });
    assert.deepEqual(await control.sendCommand({ action: 'status' }, sock), { error: 'dispatcher is starting' });
    assert.equal(control.STARTING_ERROR, 'dispatcher is starting');

    let shutdowns = 0;
    const handlers = { onShutdown: () => { shutdowns += 1; }, getAgentSession: async () => null };
    const state = fakeState();
    // The health endpoint starts with the handlers: give it a free port of its own.
    process.env.J41_HEALTH_PORT = String(await freePort());
    const same = control.attachControlHandlers(r.server, state, handlers);
    assert.equal(same, r.server);
    const status = await control.sendCommand({ action: 'status' }, sock);
    assert.equal(status.error, undefined, JSON.stringify(status));
    assert.equal(status.active, 0);
    assert.deepEqual(await ask(sock, 'not json'), { error: 'invalid JSON' });
  } finally {
    control.stopControlServer(r.server);
  }
  assert.equal(fs.existsSync(sock), false, 'closing the server removes its socket');
});

test('F1: attachControlHandlers refuses a server that was never bound', () => {
  assert.throws(() => control.attachControlHandlers(null, fakeState(), {}), /no bound control server/);
});

test('F1: two processes racing to bind one path: exactly one listens, every round', { timeout: 120_000 }, async () => {
  for (let round = 0; round < 8; round++) {
    const dir = tmp();
    const sock = path.join(dir, 'control.sock');
    const barrier = path.join(dir, 'go');
    const kids = [0, 1, 2].map(() => spawn(process.execPath, [path.join(__dirname, 'fixtures', 'control-bind-racer.js'), SRC, sock, barrier], {
      stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, HOME: TEST_HOME },
    }));
    const lines = kids.map((k) => {
      const got = [];
      let buf = '';
      const waiters = [];
      k.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) !== -1) { got.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
        while (waiters.length && got.length >= waiters[0].n) waiters.shift().resolve();
      });
      return { got, until: (n) => (got.length >= n ? Promise.resolve() : new Promise((resolve) => waiters.push({ n, resolve }))) };
    });
    try {
      await Promise.all(lines.map((l) => l.until(1)));
      assert.deepEqual(lines.map((l) => l.got[0]), ['ready', 'ready', 'ready']);
      fs.writeFileSync(barrier, '');
      await Promise.all(lines.map((l) => l.until(2)));
      const results = lines.map((l) => JSON.parse(l.got[1]));
      assert.equal(results.filter((x) => x.ok).length, 1, `round ${round}: ${JSON.stringify(results)}`);
      for (const x of results.filter((y) => !y.ok)) assert.ok(['STARTING', 'LIVE'].includes(x.code), JSON.stringify(results));
      // The one socket on the path is the winner's, and it is up.
      assert.deepEqual(await ask(sock, '{"action":"status"}'), { error: 'dispatcher is starting' });
      assert.equal(fs.existsSync(`${sock}.lock`), false, 'no lock left behind');
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.steal') || f.includes('.tmp')), []);
    } finally {
      for (const k of kids) { try { k.kill('SIGKILL'); } catch { /* gone */ } }
      await Promise.all(kids.map((k) => (k.exitCode !== null || k.signalCode !== null ? null : new Promise((r) => k.once('exit', r)))));
    }
  }
});

test('F1: a fresh bind lock refuses ("another dispatcher is starting"); nothing is bound and the lock is left alone', async () => {
  const sock = path.join(tmp(), 'control.sock');
  const theirs = '4242:1:b0123456789abcdef:s-:aaaaaaaaaaaa';
  fs.writeFileSync(`${sock}.lock`, theirs);
  const r = await bind({ socketPath: sock });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'STARTING');
  assert.match(r.reason, /another dispatcher is starting/);
  assert.equal(fs.existsSync(sock), false, 'no socket bound');
  assert.equal(fs.readFileSync(`${sock}.lock`, 'utf8'), theirs, 'their lock is theirs');
});

test('F1: a lock just under 30 s old still refuses; one over 30 s old is replaced and the bind proceeds', async () => {
  assert.equal(control.BIND_LOCK_STALE_MS, 30_000);
  const sock = path.join(tmp(), 'control.sock');
  const lock = `${sock}.lock`;
  fs.writeFileSync(lock, '4242:1:b0123456789abcdef:s-:aaaaaaaaaaaa');
  const at = (msAgo) => { const t = (Date.now() - msAgo) / 1000; fs.utimesSync(lock, t, t); };
  at(25_000);
  const young = await bind({ socketPath: sock });
  assert.equal(young.ok, false);
  assert.equal(young.code, 'STARTING');
  assert.equal(fs.existsSync(sock), false);
  at(31_000);
  const r = await bind({ socketPath: sock });
  assert.equal(r.ok, true, JSON.stringify(r));
  try {
    assert.deepEqual(await ask(sock, '{}'), { error: 'dispatcher is starting' });
    assert.equal(fs.existsSync(lock), false, 'released after the bind');
    assert.deepEqual(fs.readdirSync(path.dirname(sock)).sort(), ['control.sock'], 'no gate or temp file left');
  } finally { control.stopControlServer(r.server); }
});

test('F1: a stale lock whose gate a live process holds is not taken (fail closed)', async () => {
  const sock = path.join(tmp(), 'control.sock');
  const lock = `${sock}.lock`;
  fs.writeFileSync(lock, '4242:1:b0123456789abcdef:s-:aaaaaaaaaaaa');
  const t = (Date.now() - 60_000) / 1000;
  fs.utimesSync(lock, t, t);
  fs.writeFileSync(`${lock}.steal`, sg.ownerToken()); // this (live) process is mid-takeover
  const r = await bind({ socketPath: sock });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'STARTING');
  assert.equal(fs.existsSync(sock), false);
});

test('F1: a stale lock that another starter replaces while this one judges it is not taken over', async () => {
  const sock = path.join(tmp(), 'control.sock');
  const lock = `${sock}.lock`;
  fs.writeFileSync(lock, '4242:1:b0123456789abcdef:s-:aaaaaaaaaaaa');
  const t = (Date.now() - 60_000) / 1000;
  fs.utimesSync(lock, t, t);
  const theirs = '4343:1:b0123456789abcdef:s-:cccccccccccc';
  // Right after this process reads the lock's age (old), another starter takes it over.
  const realStat = fs.statSync;
  let swapped = false;
  fs.statSync = function (p, ...rest) {
    const out = realStat.call(fs, p, ...rest);
    if (!swapped && String(p) === lock) { swapped = true; fs.writeFileSync(lock, theirs); }
    return out;
  };
  let r;
  try { r = await bind({ socketPath: sock }); } finally { fs.statSync = realStat; }
  assert.equal(swapped, true);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'STARTING');
  assert.equal(fs.existsSync(sock), false, 'nothing bound');
  assert.equal(fs.readFileSync(lock, 'utf8'), theirs, 'the other starter keeps its lock');
  assert.deepEqual(fs.readdirSync(path.dirname(sock)).sort(), ['control.sock.lock'], 'our gate is gone');
});

test('F1: the socket is probed again under the lock: a live daemon\'s socket is never unlinked or replaced', async () => {
  const sock = path.join(tmp(), 'control.sock');
  const first = await liveListener(sock);
  try {
    const ino = fs.statSync(sock).ino;
    const r = await bind({ socketPath: sock });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'LIVE');
    assert.match(r.reason, /another dispatcher answers/);
    assert.equal(fs.statSync(sock).ino, ino, 'the same socket file');
    assert.deepEqual(await ask(sock, '{}'), { who: 'the first daemon' }, 'and it still reaches the first daemon');
    assert.equal(fs.existsSync(`${sock}.lock`), false, 'the lock is released on refusal');
  } finally { await closeServer(first); }
});

test('F1: a probe that cannot tell (a timeout, another error, a throw) refuses; the socket file is left', async () => {
  for (const probe of [
    async () => ({ live: true, code: 'TIMEOUT' }),
    async () => ({ live: true, code: 'EACCES' }),
    async () => { throw new Error('boom'); },
    async () => null,
  ]) {
    const sock = path.join(tmp(), 'control.sock');
    fs.writeFileSync(sock, 'not a socket, but not ours to remove');
    const r = await bind({ socketPath: sock, probe });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'LIVE');
    assert.ok(fs.existsSync(sock));
    assert.equal(fs.existsSync(`${sock}.lock`), false);
  }
});

test('F1: a dead daemon\'s leftover socket (nobody listening) is replaced', async () => {
  const sock = path.join(tmp(), 'control.sock');
  await deadSocket(sock);
  const r = await bind({ socketPath: sock });
  assert.equal(r.ok, true, JSON.stringify(r));
  try {
    assert.deepEqual(await ask(sock, '{}'), { error: 'dispatcher is starting' });
  } finally { control.stopControlServer(r.server); }
});

test('F1: a listen error refuses (never "running on unbound"), and releases the lock', async () => {
  const dir = tmp();
  const sock = path.join(dir, 'no-such-dir', 'control.sock'); // bind() fails: no directory
  const lock = path.join(dir, 'control.sock.lock');
  const r = await bind({ socketPath: sock, lockPath: lock });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'LISTEN_FAILED');
  assert.equal(r.server, undefined);
  assert.equal(fs.existsSync(lock), false);
});

test('F1: a stale socket that cannot be removed refuses', async () => {
  const dir = tmp();
  const sock = path.join(dir, 'control.sock');
  fs.mkdirSync(sock); // connect() to a directory is ECONNREFUSED (stale); unlink() of one fails
  const r = await bind({ socketPath: sock });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'UNLINK_FAILED');
  assert.ok(fs.statSync(sock).isDirectory());
});

test('F1: a bind lock taken over while the socket was probed stops the bind: nothing is unlinked', async () => {
  const sock = path.join(tmp(), 'control.sock');
  await deadSocket(sock);
  const ino = fs.statSync(sock).ino;
  const theirs = '4242:1:b0123456789abcdef:s-:bbbbbbbbbbbb';
  const probe = async () => { fs.writeFileSync(`${sock}.lock`, theirs); return { live: false, code: 'ECONNREFUSED' }; };
  const r = await bind({ socketPath: sock, probe });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'LOCK_LOST');
  assert.equal(fs.statSync(sock).ino, ino, 'the socket file was not touched');
  assert.equal(fs.readFileSync(`${sock}.lock`, 'utf8'), theirs, 'and the new holder keeps its lock');
});

test('F1: an unwritable lock directory refuses (fail closed)', async () => {
  const dir = tmp();
  const r = await bind({ socketPath: path.join(dir, 'control.sock'), lockPath: path.join(dir, 'missing', 'control.sock.lock') });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'LOCK_FAILED');
  assert.equal(fs.existsSync(path.join(dir, 'control.sock')), false);
});

test('F1: stopControlServer never unlinks a socket this process does not listen on', async () => {
  const first = await liveListener(control.SOCKET_PATH);
  try {
    control.stopControlServer(null);
    control.stopControlServer(net.createServer()); // created, never bound
    assert.ok(fs.existsSync(control.SOCKET_PATH), 'another daemon\'s live socket is left alone');
    assert.deepEqual(await ask(control.SOCKET_PATH, '{}'), { who: 'the first daemon' });
  } finally { await closeServer(first); }
});

test('F1: startControlServer (bind late, after a blind unlink) is gone', () => {
  assert.equal(control.startControlServer, undefined);
  const src = fs.readFileSync(path.join(SRC, 'control.js'), 'utf8');
  assert.equal((src.match(/unlinkSync\(/g) || []).length, 2, 'only the bind (under its lock) and the lock release unlink anything');
});

test('F1: `ctl status` against a dispatcher that is still starting says so and exits 1', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ctlstart-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  const r = await bind({ socketPath: path.join(dir, 'control.sock') });
  assert.equal(r.ok, true);
  const run = (args) => new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(SRC, 'cli.js'), 'ctl', ...args], { env: { ...process.env, HOME: home, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ code, out, err }));
  });
  try {
    const plain = await run(['status']);
    assert.equal(plain.code, 1, plain.out + plain.err);
    assert.match(plain.err, /dispatcher is starting/i);
    assert.doesNotMatch(plain.out, /Uptime/);
    const json = await run(['status', '--json']);
    assert.equal(json.code, 1, json.out + json.err);
    assert.deepEqual(JSON.parse(json.out), { error: 'dispatcher is starting' });
  } finally { control.stopControlServer(r.server); }
});

test('F1: the wallet\'s in-flight check reads a starting daemon as "did not answer", not as "nothing in flight"', async () => {
  const { walletPendingWrites } = require('../src/cli.js');
  const pidFile = path.join(TEST_HOME, '.j41', 'dispatcher', 'dispatcher.pid');
  fs.writeFileSync(pidFile, '4242');
  const r = await bind();
  assert.equal(r.ok, true, JSON.stringify(r));
  try {
    const starting = await walletPendingWrites();
    assert.equal(starting.running, true);
    assert.equal(starting.reachable, false);
    assert.equal(starting.error, 'dispatcher is starting');
    process.env.J41_HEALTH_PORT = String(await freePort());
    control.attachControlHandlers(r.server, fakeState(), {});
    const serving = await walletPendingWrites();
    assert.equal(serving.reachable, true, JSON.stringify(serving));
  } finally { control.stopControlServer(r.server); fs.rmSync(pidFile, { force: true }); }
});
