'use strict';
// Preloaded into a program (NODE_OPTIONS=--require) by the tests that stop one in the middle. KILL_AT says when it is gone:
//   "<step> before|after"          its purchase's file gets this step
//   "write <n> before|after"       the n-th file that a payment or a purchase puts in its place, or of those that KILL_FILES names
//   "/v1/tx/broadcast before|after" a request whose path ends like this: before it leaves, or once its answer is there
const fs = require('node:fs');

// No program outlives its test for long, also if that one was stopped before it could look after it.
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 90_000).unref();

const at = (process.env.KILL_AT || '').split(' ');
const when = at.at(-1);
const die = () => process.kill(process.pid, 'SIGKILL');
const files = new RegExp(process.env.KILL_FILES || '(/payments/.*|/wallet-pending|/data-purchases/.*)\\.json$');
let writes = 0;
for (const fn of ['renameSync', 'linkSync']) {
  const real = fs[fn];
  fs[fn] = function writeAndDie(from, to) {
    let isIt = false;
    if (at[0] === 'write' && files.test(to)) {
      writes += 1;
      isIt = writes === Number(at[1]);
    } else if (fn === 'renameSync' && /data-purchases\/[^/]+\.json$/.test(to)) isIt = JSON.parse(fs.readFileSync(from, 'utf8')).step === at[0];
    if (isIt && when === 'before') die();
    real(from, to);
    if (isIt) die();
  };
}
const { fetch } = globalThis;
globalThis.fetch = async function fetchAndDie(url, options) {
  const isIt = at[0].startsWith('/') && new URL(url).pathname.endsWith(at[0]);
  if (isIt && when === 'before') die();
  const answer = await fetch(url, options);
  if (isIt) die();
  return answer;
};
