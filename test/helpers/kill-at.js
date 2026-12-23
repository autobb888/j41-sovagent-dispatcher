'use strict';
/**
 * Loaded before a worker (NODE_OPTIONS): it ends with SIGKILL right before its n-th step (KILL_AT), and says how many it took when it
 * ends by itself (KILL_STEPS_IN). A step: a file is on the disk itself, gets its name or goes away; a question to the model leaves, or its answer is in.
 */
const fs = require('node:fs');
const killAt = Number(process.env.KILL_AT) || 0;
let steps = 0;
const step = () => { if (++steps === killAt) process.kill(process.pid, 'SIGKILL'); };
for (const name of ['renameSync', 'rmSync', 'fsyncSync']) {
  const real = fs[name];
  fs[name] = function counted(...args) { step(); return real.apply(this, args); };
}
const undici = require('undici'); // what the executors ask with
const realFetch = undici.fetch;
undici.fetch = async (...args) => { step(); const r = await realFetch(...args); step(); return r; };
process.on('exit', () => { fs.writeFileSync(process.env.KILL_STEPS_IN, String(steps)); });
