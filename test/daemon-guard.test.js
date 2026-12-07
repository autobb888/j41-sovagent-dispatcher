'use strict';
// Fix round 3, (d): one dispatcher per ~/.j41. M3's earlier-boot rule (src/steal-gate.js) judges a
// namespace dead because a LATER daemon boot replaced it; a second daemon running at the same time
// would make the first one's live locks read dead. The pid-file guard cannot see a second container
// (both are PID 1), and a host `start` while a container runs got through: kill(1, 0) is EPERM,
// and EPERM was swallowed. `start` now connects to control.sock before it records its boot.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const { probeControlSocket, previousDaemon } = require('../src/daemon-guard');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'j41-guard-'));

test('(d) probeControlSocket: a socket a daemon listens on is live', async () => {
  const sock = path.join(tmp(), 'control.sock');
  const server = net.createServer((c) => c.end()).listen(sock);
  await new Promise((r) => server.once('listening', r));
  try {
    const r = await probeControlSocket(sock, { timeoutMs: 2000 });
    assert.deepEqual(r, { live: true, code: 'CONNECTED' });
  } finally { await new Promise((r) => server.close(r)); }
});

test('(d) probeControlSocket: no socket file, or a socket nobody listens on (a killed daemon), is stale', async () => {
  const dir = tmp();
  assert.deepEqual(await probeControlSocket(path.join(dir, 'none.sock')), { live: false, code: 'ENOENT' });
  const sock = path.join(dir, 'control.sock');
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => child.stdout.once('data', r));
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  assert.ok(fs.existsSync(sock), 'the killed daemon left its socket file');
  assert.deepEqual(await probeControlSocket(sock), { live: false, code: 'ECONNREFUSED' });
});

test('(d) probeControlSocket: no answer within the bound, or any other error, counts as live (fail closed)', { timeout: 15_000 }, async () => {
  // A socket that never answers: its idle timeout fires as a real socket's would.
  const silent = () => {
    const e = new EventEmitter();
    let t = null;
    e.setTimeout = (ms) => { t = setTimeout(() => e.emit('timeout'), ms); };
    e.destroy = () => clearTimeout(t);
    return e;
  };
  const t0 = Date.now();
  assert.deepEqual(await probeControlSocket('/x', { timeoutMs: 50, connect: silent }), { live: true, code: 'TIMEOUT' });
  assert.ok(Date.now() - t0 < 2000);
  const failing = (code) => () => { const e = silent(); setImmediate(() => e.emit('error', Object.assign(new Error(code), { code }))); return e; };
  assert.deepEqual(await probeControlSocket('/x', { connect: failing('EACCES') }), { live: true, code: 'EACCES' });
  assert.deepEqual(await probeControlSocket('/x', { connect: () => { throw Object.assign(new Error('bad'), { code: 'ERR_INVALID_ARG' }); } }), { live: true, code: 'ERR_INVALID_ARG' });
});

test('(d) previousDaemon: EPERM is alive and cannot be stopped; pid 1 from outside its namespace is never signalled', () => {
  const kill = (code) => () => { if (code) throw Object.assign(new Error(code), { code }); return true; };
  assert.equal(previousDaemon(null, { selfPid: 50, kill: kill() }).state, 'none');
  assert.equal(previousDaemon(50, { selfPid: 50, kill: kill() }).state, 'none', 'our own pid (a container restart)');
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill() }).state, 'running');
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill('ESRCH') }).state, 'none');
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill('EPERM') }).state, 'foreign');
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill('EINVAL') }).state, 'foreign', 'anything else: fail closed');
  let signalled = false;
  assert.equal(previousDaemon(1, { selfPid: 50, kill: () => { signalled = true; } }).state, 'foreign');
  assert.equal(signalled, false, 'pid 1 here is init, not a dispatcher this process can stop');
});

const { runStart } = require('./helpers/dispatcher-harness');
const AGENTS = [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' }];

test('(d) `start` refuses while another dispatcher answers on control.sock; it writes neither the pid file nor a boot', async () => {
  let server = null;
  let sock = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: async (home) => {
      sock = path.join(home, '.j41', 'dispatcher', 'control.sock');
      server = net.createServer((c) => c.end()).listen(sock);
      await new Promise((res) => server.once('listening', res));
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /another dispatcher/i);
    assert.ok(r.stderr.includes(sock), r.stderr);
    const dir = path.join(r.home, '.j41', 'dispatcher');
    assert.equal(fs.existsSync(path.join(dir, 'dispatcher.pid')), false, 'no pid file written');
    assert.equal(fs.existsSync(path.join(dir, 'daemon-boots.json')), false, 'no boot recorded');
    assert.ok(fs.existsSync(sock), 'the live daemon\'s socket is left alone');
  } finally {
    await r.teardown();
    await new Promise((res) => server.close(res));
  }
});

test('(d) `start` goes on when control.sock is a dead daemon\'s socket (nobody listening)', async () => {
  let sock = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: async (home) => {
      sock = path.join(home, '.j41', 'dispatcher', 'control.sock');
      const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise((res) => child.stdout.once('data', res));
      child.kill('SIGKILL');
      await new Promise((res) => child.once('exit', res));
    },
  });
  try {
    assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
    assert.equal(r.timedOut, false);
    assert.ok(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json')), 'the boot is recorded');
  } finally { await r.teardown(); }
});

test('(d) `start` refuses a pid file naming a process it cannot signal (pid 1 of a container), and says which file to delete', { skip: process.pid === 1 ? 'this test runs as PID 1' : false }, async () => {
  let pidFile = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: (home) => {
      pidFile = path.join(home, '.j41', 'dispatcher', 'dispatcher.pid');
      fs.writeFileSync(pidFile, '1');
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.ok(r.stderr.includes(pidFile), r.stderr);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), '1', 'left as it was');
    assert.equal(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json')), false);
  } finally { await r.teardown(); }
});

test('(d) `start` still stops a previous dispatcher it can signal, waits for it, then starts', async () => {
  let child = null;
  const r = await runStart({
    agents: AGENTS,
    // The wait polls on the harness's virtual clock; give it virtual hours so a slow real exit of the
    // child is never read as "did not exit".
    env: { J41_STOP_WAIT_MS: String(6 * 60 * 60 * 1000) },
    beforeStart: async (home) => {
      child = spawn(process.execPath, ['-e', "setInterval(() => {}, 1000); console.log('up')"], { stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise((res) => child.stdout.once('data', res));
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'dispatcher.pid'), String(child.pid));
    },
  });
  try {
    assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
    assert.equal(r.timedOut, false);
    assert.ok(r.logged(`Stopping previous dispatcher (PID ${child.pid})`));
    assert.notEqual(child.signalCode || child.exitCode, null, 'the previous one was stopped');
    assert.equal(fs.readFileSync(path.join(r.home, '.j41', 'dispatcher', 'dispatcher.pid'), 'utf8'), String(process.pid));
  } finally {
    await r.teardown();
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

/** Replace process.kill for one fake pid only, for the length of a harnessed start. */
function fakeKill(pid, onKill) {
  const real = process.kill;
  process.kill = function (p, sig) { return p === pid ? onKill(sig) : real.call(process, p, sig); };
  return () => { process.kill = real; };
}

test('(d) `start` refuses when the previous dispatcher cannot be signalled after all (EPERM at the SIGTERM)', async () => {
  const FAKE = 3999999;
  let restore = () => {};
  const r = await runStart({
    agents: AGENTS,
    beforeStart: (home) => {
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'dispatcher.pid'), String(FAKE));
      restore = fakeKill(FAKE, (sig) => {
        if (sig === 0) return true;
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      });
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /Could not stop the previous dispatcher/);
    assert.equal(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json')), false);
  } finally { restore(); await r.teardown(); }
});

test('(d) `start` refuses when the previous dispatcher does not exit within the wait', async () => {
  const FAKE = 3999998;
  let restore = () => {};
  const r = await runStart({
    agents: AGENTS,
    env: { J41_STOP_WAIT_MS: '5000' },
    beforeStart: (home) => {
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'dispatcher.pid'), String(FAKE));
      restore = fakeKill(FAKE, () => true);
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /did not exit within/);
    assert.equal(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json')), false);
  } finally { restore(); await r.teardown(); }
});

test('N-R2-2: a started daemon refreshes its boot\'s lastSeen every minute', async () => {
  const r = await runStart({ agents: AGENTS });
  try {
    assert.deepEqual(r.exits, []);
    const file = path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json');
    const mine = () => JSON.parse(fs.readFileSync(file, 'utf8')).boots.slice(-1)[0];
    assert.equal(mine().lastSeen, undefined, 'no beat yet');
    r.clock.advance(61_000);
    const seen = mine().lastSeen;
    assert.ok(Number.isFinite(seen) && seen > mine().bootTime, JSON.stringify(mine()));
  } finally { await r.teardown(); }
});

test('(d) `start` checks for a second daemon before the pid file, the boot record and the control socket', () => {
  const CLI = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const probe = CLI.indexOf('await probeControlSocket(');
  const pidWrite = CLI.indexOf('fs.writeFileSync(PID_FILE, String(process.pid));');
  const boot = CLI.indexOf("require('./steal-gate').recordDaemonBoot();");
  const control = CLI.indexOf('startControlServer(state, {');
  assert.ok(probe > 0 && probe < pidWrite && pidWrite < boot && boot < control, `${probe} ${pidWrite} ${boot} ${control}`);
});
