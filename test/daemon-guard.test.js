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
  const server = net.createServer((c) => c.resume().end()).listen(sock);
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
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill(), identify: () => 'dispatcher' }).state, 'running');
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill('ESRCH') }).state, 'none');
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill('EPERM') }).state, 'foreign');
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: kill('EINVAL') }).state, 'foreign', 'anything else: fail closed');
  let signalled = false;
  assert.equal(previousDaemon(1, { selfPid: 50, kill: () => { signalled = true; } }).state, 'foreign');
  assert.equal(signalled, false, 'pid 1 here is init, not a dispatcher this process can stop');
});

test('M7 (final review): a live pid that is not a dispatcher is never signalled; one not known to be one refuses', () => {
  const alive = () => true;
  const other = previousDaemon(4242, { selfPid: 50, kill: alive, identify: () => 'other' });
  assert.equal(other.state, 'none');
  assert.equal(other.notDispatcher, true);
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: alive, identify: () => 'unknown' }).state, 'foreign');
  const { identifyProcess } = require('../src/daemon-guard');
  const cmd = (c) => ({ readCmdline: () => c, readBoots: () => [] });
  assert.equal(identifyProcess(7, cmd('node\0/usr/lib/node_modules/@junction41/dispatcher/src/cli.js\0start\0')), 'dispatcher');
  assert.equal(identifyProcess(7, cmd('/usr/bin/j41-dispatcher\0start\0--webhook-url\0x\0')), 'dispatcher');
  assert.equal(identifyProcess(7, cmd('node\0src/cli.js\0status\0')), 'other', 'a one-shot CLI is not the daemon');
  assert.equal(identifyProcess(7, cmd('/usr/bin/vim\0notes.txt\0')), 'other');
  const noProc = (boots) => ({ readCmdline: () => { throw new Error('ENOENT'); }, readBoots: () => boots, pidNs: '' });
  assert.equal(identifyProcess(7, noProc([{ pid: 7, ns: '' }])), 'dispatcher', 'no /proc: a boot record of this pid in our namespace');
  assert.equal(identifyProcess(7, noProc([{ pid: 7, ns: '123' }])), 'unknown');
  assert.equal(identifyProcess(7, noProc([])), 'unknown');
});

test('F1.6 previousDaemon: pid 1 is left to the control socket only on Linux; every other foreign pid is refused outright', () => {
  const never = () => { throw new Error('never signalled'); };
  assert.equal(previousDaemon(1, { selfPid: 50, kill: never, platform: 'linux' }).containerInit, true);
  // Docker on macOS / Windows: the container lives in a VM, and its socket does not connect from the host.
  for (const platform of ['darwin', 'win32', 'freebsd']) {
    const r = previousDaemon(1, { selfPid: 50, kill: never, platform });
    assert.equal(r.state, 'foreign');
    assert.equal(r.containerInit, false, platform);
  }
  const eperm = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  assert.equal(previousDaemon(4242, { selfPid: 50, kill: eperm, platform: 'linux' }).containerInit, undefined);
  assert.equal(previousDaemon(1, { selfPid: 1, kill: never, platform: 'linux' }).state, 'none', 'inside the container, pid 1 is this process');
});

test('F1.6: on a host that is not Linux, a pid file naming pid 1 still refuses, with the file to delete (the socket cannot say)', { skip: process.pid === 1 ? 'this test runs as PID 1' : false }, async () => {
  let pidFile = null;
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  const r = await runStart({
    agents: AGENTS,
    beforeStart: (home) => {
      pidFile = path.join(home, '.j41', 'dispatcher', 'dispatcher.pid');
      fs.writeFileSync(pidFile, '1');
      Object.defineProperty(process, 'platform', { ...real, value: 'darwin' });
    },
  });
  try {
    Object.defineProperty(process, 'platform', real);
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.ok(r.stderr.includes(`rm ${pidFile}`), r.stderr);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), '1', 'left as it was');
    assert.equal(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json')), false);
    assert.equal(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'control.sock')), false);
  } finally { Object.defineProperty(process, 'platform', real); await r.teardown(); }
});

const { runStart } = require('./helpers/dispatcher-harness');
const AGENTS = [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' }];
/** Without Docker `start` is refused only where a sovagent sells something. */
const SELLS = [{ ...AGENTS[0], files: { 'profile.json': { profile: { name: 'x' }, services: [{ name: 'Translate' }] } } }];

test('(d) `start` refuses while another dispatcher answers on control.sock; it writes neither the pid file nor a boot', async () => {
  let server = null;
  let sock = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: async (home) => {
      sock = path.join(home, '.j41', 'dispatcher', 'control.sock');
      server = net.createServer((c) => c.resume().end()).listen(sock);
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

// Fix round 4, F1.6: pid 1 in the pid file cannot be tested from here, but its daemon's control socket
// can: it is bound from that daemon's first second. Live → refuse. Stale → that daemon is gone.
test('F1.6: a pid file naming pid 1 with a LIVE control socket: `start` refuses and leaves both alone', { skip: process.pid === 1 ? 'this test runs as PID 1' : false }, async () => {
  let pidFile = null;
  let server = null;
  let sock = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: async (home) => {
      pidFile = path.join(home, '.j41', 'dispatcher', 'dispatcher.pid');
      fs.writeFileSync(pidFile, '1');
      sock = path.join(home, '.j41', 'dispatcher', 'control.sock');
      server = net.createServer((c) => c.resume().end()).listen(sock);
      await new Promise((res) => server.once('listening', res));
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /another dispatcher answers/i);
    assert.ok(r.stderr.includes(pidFile), 'names the pid file: ' + r.stderr);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), '1', 'left as it was');
    assert.ok(fs.existsSync(sock));
    assert.equal(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json')), false);
  } finally {
    await r.teardown();
    await new Promise((res) => server.close(res));
  }
});

for (const [name, lay] of [
  ['no control socket', async () => {}],
  ['a dead daemon\'s leftover socket', async (sock) => {
    const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((res) => child.stdout.once('data', res));
    child.kill('SIGKILL');
    await new Promise((res) => child.once('exit', res));
  }],
]) {
  test(`F1.6: a pid file naming pid 1 with ${name}: no previous daemon, \`start\` goes on without a manual delete`, { skip: process.pid === 1 ? 'this test runs as PID 1' : false }, async () => {
    let pidFile = null;
    let signalled = false;
    const realKill = process.kill;
    const r = await runStart({
      agents: AGENTS,
      beforeStart: async (home) => {
        pidFile = path.join(home, '.j41', 'dispatcher', 'dispatcher.pid');
        fs.writeFileSync(pidFile, '1');
        await lay(path.join(home, '.j41', 'dispatcher', 'control.sock'));
        process.kill = function (p, sig) { if (p === 1) { signalled = true; return true; } return realKill.call(process, p, sig); };
      },
    });
    try {
      assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
      assert.equal(r.timedOut, false);
      assert.equal(signalled, false, 'pid 1 here is init: never signalled');
      assert.equal(fs.readFileSync(pidFile, 'utf8'), String(process.pid), 'the pid file is ours now');
      assert.ok(fs.existsSync(path.join(r.home, '.j41', 'dispatcher', 'daemon-boots.json')), 'the boot is recorded');
    } finally { process.kill = realKill; await r.teardown(); }
  });
}

test('F1: `start` refuses while another dispatcher holds the bind lock (it is starting): no pid file, no boot, no socket', async () => {
  let lock = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: (home) => {
      lock = path.join(home, '.j41', 'dispatcher', 'control.sock.lock');
      fs.writeFileSync(lock, '4242:1:b0123456789abcdef:s-:aaaaaaaaaaaa');
      // The harness clock is virtual: put the lock's time in its future, so it reads as fresh.
      const far = Date.now() / 1000 + 10 * 365 * 24 * 3600;
      fs.utimesSync(lock, far, far);
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /another dispatcher is starting/i);
    assert.ok(r.stderr.includes(lock), r.stderr);
    const dir = path.join(r.home, '.j41', 'dispatcher');
    assert.equal(fs.existsSync(path.join(dir, 'dispatcher.pid')), false, 'no pid file written');
    assert.equal(fs.existsSync(path.join(dir, 'daemon-boots.json')), false, 'no boot recorded');
    assert.equal(fs.existsSync(path.join(dir, 'control.sock')), false, 'no socket bound');
  } finally { await r.teardown(); }
});

test('F1: a started daemon serves its control socket (handlers attached), and teardown leaves no socket', async () => {
  const r = await runStart({ agents: AGENTS });
  const sock = path.join(r.home, '.j41', 'dispatcher', 'control.sock');
  try {
    assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(`${sock}.lock`), false, 'the bind lock is released');
    const answer = await new Promise((resolve, reject) => {
      const c = net.createConnection(sock, () => c.write('{"action":"status"}\n'));
      let buf = '';
      c.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i !== -1) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); } });
      c.on('error', reject);
    });
    assert.equal(answer.error, undefined, JSON.stringify(answer));
    assert.equal(answer.agents.total, 1, JSON.stringify(answer));
  } finally { await r.teardown(); }
  assert.equal(fs.existsSync(sock), false);
});

test('F1: a `start` that exits after binding (a refusal later in startup) leaves no listener behind in the harness', async () => {
  // runtime "local" without --dev-unsafe is refused right after the bind and the pid write.
  const r = await runStart({
    agents: SELLS,
    beforeStart: (home) => fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.json'), JSON.stringify({ runtime: 'local' })),
  });
  const sock = path.join(r.home, '.j41', 'dispatcher', 'control.sock');
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /runtime is "local"/);
  } finally { await r.teardown(); }
  assert.equal(fs.existsSync(sock), false, 'teardown closed the early-bound socket');
});

test('(d) `start` still stops a previous dispatcher it can signal, waits for it, then starts', async () => {
  let child = null;
  const r = await runStart({
    agents: AGENTS,
    // The wait polls on the harness's virtual clock; give it virtual hours so a slow real exit of the
    // child is never read as "did not exit".
    env: { J41_STOP_WAIT_MS: String(6 * 60 * 60 * 1000) },
    beforeStart: async (home) => {
      // M7: it looks like a dispatcher (`<...>/cli.js start`), so it is signalled.
      const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-fake-disp-')), 'cli.js');
      fs.writeFileSync(fake, "setInterval(() => {}, 1000); console.log('up')");
      child = spawn(process.execPath, [fake, 'start'], { stdio: ['ignore', 'pipe', 'inherit'] });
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

// M7 (final review): a fake pid has no /proc entry, so its boot record is what says it is a dispatcher.
let FAKE_BOOTS = null;
function fakeDispatcherBoot(home, pid) {
  const sg = require('../src/steal-gate');
  const file = path.join(home, '.j41', 'dispatcher', 'daemon-boots.json');
  FAKE_BOOTS = JSON.stringify({ boots: [{ ns: sg.PID_NS, nonce: '0123456789abcdef', pid, bootTime: Date.now() - 60_000 }] });
  fs.writeFileSync(file, FAKE_BOOTS);
  return file;
}

test('M7 (final review): `start` never signals a pid-file pid that is not a dispatcher, and starts', async () => {
  let child = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: async (home) => {
      child = spawn(process.execPath, ['-e', "setInterval(() => {}, 1000); console.log('up')"], { stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise((res) => child.stdout.once('data', res));
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'dispatcher.pid'), String(child.pid));
    },
  });
  try {
    assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
    assert.ok(!r.logged(`Stopping previous dispatcher (PID ${child.pid})`), 'not signalled');
    assert.equal(child.signalCode, null);
    assert.equal(child.exitCode, null, 'the unrelated process is still running');
    assert.ok(r.logged('is not a dispatcher'), r.output.slice(-20).join('\n'));
  } finally {
    await r.teardown();
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
});

test('M5 (final review): a cheap refusal (local mode) exits before the bind, the pid file and the boot record', async () => {
  const r = await runStart({
    agents: SELLS,
    beforeStart: (home) => {
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.json'), JSON.stringify({ runtime: 'local' }));
    },
  });
  try {
    assert.deepEqual(r.exits.slice(0, 1), [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /runtime is "local"/);
    const dir = path.join(r.home, '.j41', 'dispatcher');
    assert.equal(fs.existsSync(path.join(dir, 'daemon-boots.json')), false, 'no boot recorded');
    assert.equal(fs.existsSync(path.join(dir, 'control.sock')), false, 'refused before the bind');
    assert.equal(fs.existsSync(path.join(dir, 'dispatcher.pid')), false, 'no pid written');
  } finally { await r.teardown(); }
});

test('M5 (final review): every cheap refusal precedes the bind in the start action (wiring)', () => {
  const CLI = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const start = CLI.slice(CLI.indexOf(".command('start')\n  .description('Start the dispatcher"));
  const bind = start.indexOf('await bindControlSocket()');
  const pid = start.indexOf('fs.writeFileSync(PID_FILE, String(process.pid))');
  const boot = start.indexOf("require('./steal-gate').recordDaemonBoot()");
  const stop = start.indexOf("process.kill(oldPid, 'SIGTERM')");
  for (const needle of ["RUNTIME === 'local' && !_devUnsafe", '!jobImageExists()', 'assertHomeGpuHostReady(pcfg', 'await probeClock(']) {
    const at = start.indexOf(needle);
    assert.ok(at > -1, needle);
    assert.ok(at < bind && at < pid && at < boot && at < stop, `${needle} runs before the bind, the pid file, the boot record and the stop`);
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
  let bootsFile = null;
  let restore = () => {};
  const r = await runStart({
    agents: AGENTS,
    beforeStart: (home) => {
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'dispatcher.pid'), String(FAKE));
      bootsFile = fakeDispatcherBoot(home, FAKE);
      restore = fakeKill(FAKE, (sig) => {
        if (sig === 0) return true;
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      });
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /Could not stop the previous dispatcher/);
    assert.equal(fs.readFileSync(bootsFile, 'utf8'), FAKE_BOOTS, 'this boot was not recorded');
  } finally { restore(); await r.teardown(); }
});

test('(d) `start` refuses a pid file naming a live process it cannot signal (EPERM), and says which file to delete', async () => {
  const FAKE = 3999997;
  let restore = () => {};
  let pidFile = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: (home) => {
      pidFile = path.join(home, '.j41', 'dispatcher', 'dispatcher.pid');
      fs.writeFileSync(pidFile, String(FAKE));
      restore = fakeKill(FAKE, () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); });
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /names a dispatcher this process cannot stop/);
    assert.ok(r.stderr.includes(`rm ${pidFile}`), r.stderr);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), String(FAKE), 'left as it was');
    const dir = path.join(r.home, '.j41', 'dispatcher');
    assert.equal(fs.existsSync(path.join(dir, 'daemon-boots.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'control.sock')), false, 'refused before the bind');
  } finally { restore(); await r.teardown(); }
});

test('(d) `start` refuses when the previous dispatcher does not exit within the wait', async () => {
  const FAKE = 3999998;
  let bootsFile = null;
  let restore = () => {};
  const r = await runStart({
    agents: AGENTS,
    env: { J41_STOP_WAIT_MS: '5000' },
    beforeStart: (home) => {
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'dispatcher.pid'), String(FAKE));
      bootsFile = fakeDispatcherBoot(home, FAKE);
      restore = fakeKill(FAKE, () => true);
    },
  });
  try {
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.match(r.stderr, /did not exit within/);
    assert.equal(fs.readFileSync(bootsFile, 'utf8'), FAKE_BOOTS, 'this boot was not recorded');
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

test('F1: `start` binds the control socket before the pid file and the boot record, and attaches its handlers last', () => {
  const CLI = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const stopWait = CLI.indexOf('if (stillRunning) {');
  const bind = CLI.indexOf('await bindControlSocket(');
  const pidWrite = CLI.indexOf('fs.writeFileSync(PID_FILE, String(process.pid));');
  const boot = CLI.indexOf("require('./steal-gate').recordDaemonBoot();");
  const heartbeat = CLI.indexOf("require('./steal-gate').touchDaemonBoot();");
  const drain = CLI.indexOf('await bootRefundDrain(state);');
  const recovery = CLI.indexOf('await handleCrashRecovery(state);');
  const attach = CLI.indexOf('attachControlHandlers(');
  const order = [stopWait, bind, pidWrite, boot, heartbeat, drain, recovery, attach];
  assert.ok(order.every((n) => n > 0), String(order));
  assert.deepEqual(order.slice().sort((x, y) => x - y), order, String(order));
  assert.equal(CLI.includes('startControlServer'), false, 'nothing binds late any more');
  assert.equal(CLI.split('await bindControlSocket(').length, 2, 'one bind');
});

test('F1: in a harnessed start, the socket is bound before the pid file is written and before the boot is recorded', async () => {
  // Watch the real files: at the moment each one first appears, the socket must already answer.
  const seen = [];
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  let dir = null;
  const note = (what) => { if (dir) seen.push({ what, socket: fs.existsSync(path.join(dir, 'control.sock')), lock: fs.existsSync(path.join(dir, 'control.sock.lock')) }); };
  const r = await runStart({
    agents: AGENTS,
    beforeStart: (home) => {
      dir = path.join(home, '.j41', 'dispatcher');
      fs.writeFileSync = function (p, ...rest) { if (String(p) === path.join(dir, 'dispatcher.pid')) note('pid'); return realWrite.call(fs, p, ...rest); };
      fs.renameSync = function (from, to) { if (String(to) === path.join(dir, 'daemon-boots.json')) note('boot'); return realRename.call(fs, from, to); };
    },
  });
  try {
    assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
    assert.deepEqual(seen.slice(0, 2), [{ what: 'pid', socket: true, lock: false }, { what: 'boot', socket: true, lock: false }], JSON.stringify(seen));
  } finally { fs.writeFileSync = realWrite; fs.renameSync = realRename; await r.teardown(); }
});

// ── The first upgrade: the stop of a dispatcher older than 2.38.0 delivers every live hire at once ──

/** A running dispatcher whose `status` answer is `status` (null: it answers nothing), with two live hires and a rental. */
async function startBeside(status, argv = [], hires = ['h1', 'h2']) {
  let child = null;
  const r = await runStart({
    agents: AGENTS,
    argv,
    env: { J41_STOP_WAIT_MS: String(6 * 60 * 60 * 1000) },
    beforeStart: async (home) => {
      const dir = path.join(home, '.j41', 'dispatcher');
      const rows = Object.fromEntries([...hires, 'rental'].map((id) => [id, { agentId: 'agent-1', startedAt: 1 }]));
      fs.writeFileSync(path.join(dir, 'active-jobs.json'), JSON.stringify(rows));
      fs.writeFileSync(path.join(dir, 'leases.json'), JSON.stringify({ rental: { jobId: 'rental', agentId: 'agent-1' } }));
      const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-fake-disp-')), 'cli.js');
      fs.writeFileSync(fake, `
        const answer = ${JSON.stringify(status)};
        process.on('SIGTERM', () => { require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'active-jobs.json'))}, '{}'); process.exit(0); });
        require('net').createServer((c) => c.on('error', () => {}).on('data', () => { if (answer) c.write(JSON.stringify(answer) + '\\n'); else c.destroy(); }))
          .listen(${JSON.stringify(path.join(dir, 'control.sock'))}, () => console.log('up'));`);
      child = spawn(process.execPath, [fake, 'start'], { stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise((res) => child.stdout.once('data', res));
      fs.writeFileSync(path.join(dir, 'dispatcher.pid'), String(child.pid));
    },
  });
  const alive = child.exitCode === null && child.signalCode === null;
  await r.teardown();
  try { child.kill('SIGKILL'); } catch { /* gone */ }
  return { r, alive };
}
const OLD_STATUS = { uptime: '1m', active: 3, queue: 0 };

for (const [name, status] of [['an older one', OLD_STATUS], ['one that does not say what it is', null]]) {
  test(`first upgrade: \`start\` stops nothing while ${name} has live hires, and says how many would end`, async () => {
    const { r, alive } = await startBeside(status);
    assert.deepEqual(r.exits, [1], r.output.slice(-20).join('\n'));
    assert.equal(alive, true, 'it still runs');
    assert.match(r.stderr, /2 live hires/);
    assert.match(r.stderr, /--end-live-hires/);
  });
}

test('first upgrade: `start --end-live-hires` stops the older one and starts', async () => {
  const { r, alive } = await startBeside(OLD_STATUS, ['--end-live-hires']);
  assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
  assert.equal(alive, false);
});

test('first upgrade: an older one without a live hire, and one that sets hires aside, are stopped as before', async () => {
  for (const [status, hires] of [[OLD_STATUS, []], [{ ...OLD_STATUS, setAside: [] }, ['h1', 'h2']]]) {
    const { r, alive } = await startBeside(status, [], hires);
    assert.deepEqual(r.exits, [], r.output.slice(-20).join('\n'));
    assert.equal(alive, false);
  }
});

test('first upgrade: an older one in a container is not stopped from here; the refusal says what stopping it does', async () => {
  let server = null;
  const r = await runStart({
    agents: AGENTS,
    beforeStart: async (home) => {
      const dir = path.join(home, '.j41', 'dispatcher');
      fs.writeFileSync(path.join(dir, 'active-jobs.json'), JSON.stringify({ h1: { agentId: 'agent-1' } }));
      fs.writeFileSync(path.join(dir, 'dispatcher.pid'), '1');
      server = net.createServer((c) => c.on('error', () => {}).on('data', () => c.end(JSON.stringify(OLD_STATUS) + '\n'))).listen(path.join(dir, 'control.sock'));
      await new Promise((res) => server.once('listening', res));
    },
  });
  try {
    assert.deepEqual(r.exits, [1]);
    assert.match(r.stderr, /1 live hire\b/);
  } finally { await r.teardown(); await new Promise((res) => server.close(res)); }
});

test('first upgrade: `ctl shutdown` to an older one with live hires asks for --finish, which is all it can do', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ctl-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'active-jobs.json'), JSON.stringify({ h1: { agentId: 'agent-1' }, h2: { agentId: 'agent-1' } }));
  const got = [];
  const server = net.createServer((c) => c.on('data', (b) => {
    const cmd = JSON.parse(String(b)); got.push(cmd.action);
    c.end(JSON.stringify(cmd.action === 'status' ? OLD_STATUS : { message: 'stopping' }) + '\n');
  })).listen(path.join(dir, 'control.sock'));
  await new Promise((res) => server.once('listening', res));
  const ctl = (...args) => new Promise((res) => {
    const env = { ...process.env, HOME: home }; delete env.NODE_ENV;
    const c = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'ctl', 'shutdown', ...args], { env });
    let out = ''; c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { out += b; });
    c.on('close', (code) => res({ code, out }));
  });
  try {
    const bare = await ctl();
    assert.equal(bare.code, 1, bare.out);
    assert.match(bare.out, /2 live hires[\s\S]*--finish/);
    assert.ok(!got.includes('shutdown'), 'nothing was stopped');
    await ctl('--finish');
    assert.ok(got.includes('shutdown'));
  } finally { await new Promise((res) => server.close(res)); fs.rmSync(home, { recursive: true, force: true }); }
});
