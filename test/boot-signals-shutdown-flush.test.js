'use strict';
// Final review lane B:
//  M4  SIGINT/SIGTERM during boot exit at once (they were ignored until the end of boot; as PID 1
//      `docker stop` then ended in SIGKILL). The early pair is removed when the real one registers.
//  M8  an orderly exit waits (bounded) for the last-good leases copy (config.flushLeasePrev).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-boot-signals-'));
process.env.NODE_ENV = 'test';
const cli = require('../src/cli.js');
const CLI = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');

function withExitStub(fn) {
  const real = process.exit;
  const codes = [];
  process.exit = (c) => { codes.push(c); };
  const origErr = console.error; console.error = () => {};
  return Promise.resolve().then(fn).then(() => codes, (e) => { throw e; }).finally(() => { process.exit = real; console.error = origErr; });
}

test('M4: the early handlers exit at once, and are removed (never stacked)', async () => {
  const before = { SIGINT: process.listenerCount('SIGINT'), SIGTERM: process.listenerCount('SIGTERM') };
  const h = cli.installEarlySignalHandlers();
  cli.installEarlySignalHandlers(); // re-registering replaces the pair
  assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM + 1);
  assert.equal(process.listenerCount('SIGINT'), before.SIGINT + 1);
  const codes = await withExitStub(() => { process.listeners('SIGTERM').slice(-1)[0](); process.listeners('SIGINT').slice(-1)[0](); });
  assert.deepEqual(codes, [143, 130]);
  cli.removeEarlySignalHandlers();
  assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM);
  assert.equal(process.listenerCount('SIGINT'), before.SIGINT);
  assert.ok(h.SIGTERM);
});

test('M4: installed first thing in start, removed right where the graceful handlers register (wiring)', () => {
  const start = CLI.slice(CLI.indexOf(".command('start')\n  .description('Start the dispatcher"));
  const install = start.indexOf('installEarlySignalHandlers();');
  assert.ok(install > -1 && install < start.indexOf('ensureDirs();'), 'first thing in the action');
  assert.ok(install < start.indexOf('await bindControlSocket()'));
  assert.ok(install < start.indexOf('await bootRefundDrain('), 'before the boot drain can send');
  assert.match(start, /removeEarlySignalHandlers\(\); \/\/ M4[^\n]*\n\s*process\.on\('SIGINT', \(\) => requestShutdown\('SIGINT'\)\);\n\s*process\.on\('SIGTERM', \(\) => requestShutdown\('SIGTERM'\)\);/);
});

test('M8: an orderly exit waits for the lease copy, bounded', async () => {
  let resolveFlush;
  const flush = () => new Promise((r) => { resolveFlush = r; });
  const order = [];
  const codes = await withExitStub(async () => {
    const p = cli.exitAfterLeaseFlush(0, { flush, ms: 1000 });
    await new Promise((r) => setImmediate(r));
    order.push('flushing');
    resolveFlush();
    await p;
    order.push('exited');
  });
  assert.deepEqual(codes, [0]);
  assert.deepEqual(order, ['flushing', 'exited']);
  // A copy that never lands does not hold the exit beyond the bound.
  const t0 = Date.now();
  const codes2 = await withExitStub(() => cli.exitAfterLeaseFlush(1, { flush: () => new Promise(() => {}), ms: 50 }));
  assert.deepEqual(codes2, [1]);
  assert.ok(Date.now() - t0 < 1000);
});

test('M8: every graceful exit of gracefulShutdown goes through exitAfterLeaseFlush (wiring)', () => {
  const fn = CLI.slice(CLI.indexOf('async function gracefulShutdown(signal, '), CLI.indexOf("removeEarlySignalHandlers(); // M4"));
  assert.equal((fn.match(/exitAfterLeaseFlush\(/g) || []).length, 3);
  // The only bare exits left are the second-signal emergency exit and the shutdown watchdog.
  const bare = fn.split('\n').filter((l) => /process\.exit\(/.test(l) && !/exitAfterLeaseFlush|catch\(\(\) => process\.exit/.test(l));
  assert.equal(bare.length, 2, bare.join('\n'));
});
