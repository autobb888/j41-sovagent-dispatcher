'use strict';
// A seller's program that sells data in sealed hires, as a program of its own, for the test that kills it (sealed-sale-kill.test.js). `killAt`: it ends with
// SIGKILL at its n-th step. A step: a file gets its name or goes away, a request leaves, its answer comes in, a thread begins or has ended. It polls until the
// sale has its delivery number `until`, and nothing of it is left to do.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const threads = require('node:worker_threads');

const { killAt = 0, root, url, agent, identity, jobId, until } = JSON.parse(process.argv[2]);
let steps = 0;
const step = () => { if (++steps === killAt) process.kill(process.pid, 'SIGKILL'); };
for (const [on, name] of [[fs, 'renameSync'], [fs, 'rmSync'], [fs, 'linkSync'], [fs, 'symlinkSync'], [fs, 'unlinkSync'], [fsp, 'rename']]) {
  const real = on[name];
  on[name] = function counted(...args) {
    if (args.some((a) => typeof a === 'string' && a.startsWith(root))) step();
    return real.apply(this, args);
  };
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => { step(); const answer = await realFetch(...args); step(); return answer; };
const { Worker } = threads;
threads.Worker = class extends Worker {
  constructor(...args) { step(); super(...args); this.prependListener('exit', step); }
};

const { unlock } = require('./sealed-scene');
const { sellerProgram } = require('./sealed-sale-scene');

const say = (what) => process.stdout.write(`${JSON.stringify(what)}\n`);
unlock(root);
const program = sellerProgram({ root, url, agent, identity, lines: { push: (log) => say({ log }) }, events: { push: ([event]) => say({ event }) } });
(async () => {
  for (let i = 0; i < 100; i++) {
    await program.poll();
    const { sale } = await program.client.getJob(jobId);
    if (sale.sealedAt && sale.deliveryNumber === until) { say({ steps }); process.exit(0); }
  }
  say({ failed: 'it never came through', list: program.service.of(program.sovagent).seller.list().map(({ stage, code, sentence }) => ({ stage, code, sentence })) });
  process.exit(1);
})().catch((e) => { say({ failed: String(e?.stack ?? e) }); process.exit(1); });
