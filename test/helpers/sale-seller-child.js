'use strict';
// A seller's program for the kill -9 tests (dataset-sale-kill.test.js): it takes the hires it is given, goes on with what
// is on its disk, and ends when everything is done. It prints its events, and for how many ms at the most it did nothing
// else. `killAt` {what, step?, when} kills it at a piece of work for the disk: 'before' the thread starts, 'during', or
// 'after' it is gone.
const threads = require('node:worker_threads');

const { killAt, jobs, disputed, ...world } = JSON.parse(process.argv[2]);
const die = () => process.kill(process.pid, 'SIGKILL');

const isIt = ({ what, text }) => killAt && what === killAt.what && (!killAt.step || JSON.parse(text).step === killAt.step);
const { Worker } = threads;
threads.Worker = class extends Worker {
  constructor(file, options) {
    if (!options.env || Object.keys(options.env).length > 0 || JSON.stringify(options).includes(world.agent.wif)) throw new Error('a thread gets what it must not have');
    const isHere = isIt(options.workerData);
    if (isHere && killAt.when === 'before') die();
    super(file, options);
    if (isHere && killAt.when === 'after') this.prependListener('exit', die);
    if (isHere && killAt.when === 'during') this.once('online', () => setTimeout(die, killAt.ms));
  }
};

const { createSaleSeller } = require('../../src/dataset-sale-seller');
const { sellerOptions } = require('./sale-world');

const seller = createSaleSeller({ ...sellerOptions(world), bus: { emitEvent: (event, { why = '' }) => process.stdout.write(`${event} ${why}`.trim() + '\n') }, log: () => {} });
let [last, longest] = [performance.now(), 0];
setInterval(() => {
  const time = performance.now();
  longest = Math.max(longest, time - last);
  last = time;
}, 1);
for (const job of jobs) seller.offer(world.agent, job);
for (const [jobId, by] of disputed) seller.disputed(world.agent, jobId, by);
seller.resume();
seller.idle().then(() => process.stdout.write(`${Math.round(longest)}\n`, () => process.exit(0)));
