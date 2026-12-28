'use strict';
/**
 * `signing full` or `signing light` in a process of its own (argv[2]), with everything real but the node: that is a wallet (node-wallet.js) at WALLET, and it
 * runs while there is a file `runs` in its folder. It ends with SIGKILL right before its n-th step (KILL_AT), and says how many it took when it ends by
 * itself (KILL_STEPS_IN). A step: a file is on the disk itself, gets its name or goes away; the node is given a key, looks back, starts or stops; or
 * what came of that is known.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const killAt = Number(process.env.KILL_AT) || 0;
let steps = 0;
const step = () => { if (++steps === killAt) process.kill(process.pid, 'SIGKILL'); };
for (const name of ['renameSync', 'rmSync', 'fsyncSync']) {
  const real = fs[name];
  fs[name] = function counted(...args) { step(); return real.apply(this, args); };
}
process.on('exit', () => { fs.writeFileSync(process.env.KILL_STEPS_IN, String(steps)); });

const root = path.join(os.homedir(), '.j41', 'dispatcher', 'verus', 'verustest');
const runs = path.join(root, 'runs');
const refuse = require('../../src/node/refuse');
const { nodeOf } = require('./moving');

async function call(method, params = []) {
  if (!fs.existsSync(runs)) throw refuse('NODE_AWAY', 'The node doesn\'t answer.', { wasSent: false });
  const counts = ['importprivkey', 'rescanfromheight'].includes(method);
  if (counts) step();
  const res = await fetch(process.env.WALLET, { method: 'POST', body: JSON.stringify({ method, params }) });
  const { result, error } = await res.json();
  if (counts) step();
  if (error) throw Object.assign(new Error(error.message), { rpcCode: error.code });
  return result;
}
const now = () => (fs.existsSync(runs) ? { code: 'NODE_READY', line: 'The node is ready.', isReady: true, isUp: true, warnings: [] }
  : { code: 'NODE_STOPPED', line: 'The node is stopped.', isReady: false, isUp: false, isSetUp: true, warnings: [] });
const node = nodeOf({ call }, {
  state: now, look: async () => now(),
  start: async () => { step(); fs.writeFileSync(runs, ''); step(); },
  stop: async () => { step(); if (fs.existsSync(runs)) fs.unlinkSync(runs); step(); },
});
require('../../src/node/parts').here = () => ({ root, network: 'verustest', node }); // before anything takes it from there

const { program } = require('commander');
const { registerSigningCommand } = require('../../src/signer/command');
const { doorHere } = require('../../src/signer/here');
registerSigningCommand(program, () => ({ door: doorHere(), isLocal: () => false, unlock: async () => {}, junction41: null }));
program.parseAsync(['node', 'j41-dispatcher', 'signing', ...process.argv.slice(2)]);
