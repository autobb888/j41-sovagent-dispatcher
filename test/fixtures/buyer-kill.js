'use strict';
// Preloaded into a buyer's program (NODE_OPTIONS=--require) by test/dataset-sale-buyer.test.js. With KILL_AT
// "<step> before" or "<step> after" the program is gone in the moment that its purchase's file gets this step.
const fs = require('node:fs');

// No program outlives its test for long, also if that one was stopped before it could look after it.
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 90_000).unref();

const [step, when] = (process.env.KILL_AT || '').split(' ');
const { renameSync } = fs;
fs.renameSync = function renameAndDie(from, to) {
  const isIt = step && /data-purchases\/[^/]+\.json$/.test(to) && JSON.parse(fs.readFileSync(from, 'utf8')).step === step;
  if (isIt && when === 'before') process.kill(process.pid, 'SIGKILL');
  renameSync(from, to);
  if (isIt) process.kill(process.pid, 'SIGKILL');
};
