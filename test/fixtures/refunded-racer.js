'use strict';
// One contender in the refunded-jobs.json race (test/refunded-jobs-lock.test.js): marks N ids.
// argv: <startAtEpochMs> <prefix> <count>
process.env.NODE_ENV = 'test';
const [startAt, prefix, count] = process.argv.slice(2);
const { markJobRefunded } = require('../../src/cli.js');
const target = parseInt(startAt, 10);
while (Date.now() < target) { /* busy-wait to overlap */ }
let ok = 0;
for (let i = 0; i < Number(count); i++) if (markJobRefunded(`${prefix}-${i}`)) ok++;
process.stdout.write(String(ok));
process.exit(0);
