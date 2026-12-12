'use strict';
// Child process for the forced-interleaving send-lock tests.
//
// Like lock-racer.js, but it does not trust a wall-clock barrier chosen before it was
// spawned: under full-suite load, loading cli.js alone can take longer than that barrier,
// and the forced order of the racers collapses. This one says READY once cli.js is
// loaded, then waits for the parent's "GO <epoch-ms>" and spins to that instant plus its
// own delay (argv[3]). A winner holds the lock until the parent kills it.
process.env.NODE_ENV = 'test';
const { acquireSendLock } = require('../../src/cli.js');
const delayMs = Number(process.argv[3]) || 0;
process.stdout.write('READY\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const m = buf.match(/GO (\d+)\n/);
  if (!m) return;
  process.stdin.pause();
  const startAt = Number(m[1]) + delayMs;
  while (Date.now() < startAt) { /* barrier */ }
  const got = acquireSendLock(process.argv[2]);
  process.stdout.write(got ? 'ACQUIRED\n' : 'refused\n');
  if (got) setInterval(() => {}, 1000); // hold until killed
  else process.exit(0);
});
