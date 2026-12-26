'use strict';
// Child process for the forced-interleaving tests of the two sibling locks:
//   file    <lockPath> <delayMs> <timeoutMs>   acquireFileLockSync, hold until killed
//   history <logPath>  <delayMs> <holdMs>      withSendHistoryLock around a logged section
// Like lock-racer-gated.js it reports READY once its module is loaded and waits for
// "GO <epoch-ms>", so the delays are measured from one shared instant.
process.env.NODE_ENV = 'test';
const fs = require('fs');
const [kind, target, delayArg, extraArg] = process.argv.slice(2);
const delayMs = Number(delayArg) || 0;
const fileLock = kind === 'file' ? require('../../src/file-lock.js') : null;
const spend = kind === 'history' ? require('../../src/spend-policy.js') : null;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

process.stdout.write('READY\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const m = buf.match(/GO (\d+)\n/);
  if (!m) return;
  process.stdin.pause();
  const startAt = Number(m[1]) + delayMs;
  while (Date.now() < startAt) { /* barrier */ }
  if (kind === 'file') {
    const token = fileLock.acquireFileLockSync(target, { timeoutMs: Number(extraArg) || 5000, staleMs: 1000 });
    process.stdout.write(token ? 'ACQUIRED\n' : 'refused\n');
    if (token) setInterval(() => {}, 1000); // hold until killed
    else process.exit(0);
    return;
  }
  // history: the critical section logs its own entry and exit. Two processes inside at
  // once show up as two `enter` lines in a row.
  const holdMs = Number(extraArg) || 300;
  const got = spend.withSendHistoryLock(() => {
    fs.appendFileSync(target, `enter ${process.pid}\n`);
    sleep(holdMs);
    fs.appendFileSync(target, `exit ${process.pid}\n`);
  }, { timeoutMs: 20_000 });
  process.stdout.write(got.ok ? 'DONE\n' : 'refused\n');
  process.exit(0);
});
