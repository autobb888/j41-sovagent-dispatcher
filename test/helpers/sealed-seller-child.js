'use strict';
// A seller's program with its worker, as a program of its own, for the test that kills it. `killAt`: it ends with SIGKILL right before
// its n-th step, as in sealed-hire-child.js: a file gets its name or goes away, a request leaves. It polls until `work` is done.
// `whole`: with the real worker beside it, which asks the model at `modelUrl`. That takes seconds, so questions to Junction41 don't count there.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { work, killAt = 0, root, url, jobId, modelUrl = null } = JSON.parse(process.argv[2]);
let steps = 0;
const step = () => { if (++steps === killAt) process.kill(process.pid, 'SIGKILL'); };
for (const [on, name] of [[fs, 'renameSync'], [fs, 'rmSync'], [fs, 'linkSync'], [fs, 'unlinkSync'], [fsp, 'rename']]) {
  const real = on[name];
  on[name] = function counted(...args) {
    if (typeof args[0] === 'string' && args[0].startsWith(root)) step();
    return real.apply(this, args);
  };
}
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => { if (!modelUrl || (args[1]?.method ?? 'GET') !== 'GET') step(); return realFetch(...args); };

const { sideOf, unlock } = require('./sealed-scene');
const { sellerProgram, identityOf, LISTING, SELLER } = require('./sealed-seller-scene');
const { answerDispute } = require('../../src/sealed-hires/disputes');

const say = (what) => process.stdout.write(`${JSON.stringify(what)}\n`);
unlock(root);
const lines = { push: (line) => say({ log: line }) };
const core = sideOf({ root, name: 'seller', iAddress: SELLER, url, now: Date.now, lines });

/** What the worker has is on its disk before it says that it has it. */
const file = path.join(root, 'worker.jsonl');
const note = (what) => fs.appendFileSync(file, `${JSON.stringify(what)}\n`, { flush: true });
const got = (what, name) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).some((l) => l[0] === what && l[1] === name);
let desk = null;
let isEnded = false; // the session, by its buyer
const worker = { start: async (hire, d) => { note(['start', hire.text, hire.isAgain]); desk = d; return { message: async (m) => note(['message', m.text, m.commit]), step: async (e) => note(['step', e.what, e.key]), stop: async () => {} }; } };
const program = sellerProgram({
  root, url, core, now: Date.now, lines, worker,
  o: { ...(modelUrl ? { startWork: require('./sealed-work-scene').realWorker({ model: { url: modelUrl }, log: (line) => lines.push(line) }) } : {}), payers: [], events: [], node: { describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => ({ iAddress: who, identity: identityOf([LISTING]) }) } },
});
const stageOf = () => program.seller.list().find((h) => h.jobId === jobId)?.stage;
/** It was delivered before the kill: then no worker is started for it, and nothing of the step is left to do. */
const isDelivered = () => stageOf() === 'delivered' && program.seller.steps.open(core.byJob(jobId)).length === 0;
const result = path.join(root, 'result.txt');

/** What a worker does at this point of the hire; true once it is through. */
const WORKS = {
  take: async () => stageOf() === 'taken',
  ask: async () => desk !== null && (await desk.answer({ id: 'q', text: 'Which tone?' })).sent && (await desk.askMore({ id: 'm', amount: '0.5', why: 'It is long.' })).isDone,
  deliver: async () => isDelivered() || (desk !== null && got('message', 'Formal.') && got('step', 'more') && (await desk.deliver({ text: 'Done.', files: [{ path: result, name: 'result.txt', type: 'text/plain' }] })).isDone),
  again: async () => isDelivered() || (desk !== null && got('message', 'Too short.') && got('step', 'again') && (await desk.deliver({ text: 'Better.' })).isDone),
  whole: async () => {
    if (isDelivered()) return program.seller.workingOn().length === 0;
    const log = path.join(core.byJob(jobId).dir, 'worker', 'hire-log.jsonl');
    if (fs.existsSync(log) && /"said":"[0-9a-f]{64}-1"/.test(fs.readFileSync(log, 'utf8')) && !isEnded) { isEnded = true; await program.seller.askedToEnd(jobId); }
    return false;
  },
  dispute: async () => {
    const job = await program.client.getJob(jobId);
    return job.status === 'disputed' && ((job.dispute?.action ?? 'pending') !== 'pending' || (await answerDispute({ seller: program.seller, job, action: 'refund', refundPercent: 40, words: 'Sorry.' })).isDone);
  },
};
(async () => {
  for (let i = 0; i < (modelUrl ? 1500 : 100); i++) {
    await program.poll();
    if (await WORKS[work]()) { say({ steps }); process.exit(0); }
    await new Promise((go) => { setTimeout(go, 20); });
  }
  say({ failed: 'it never came through', list: program.seller.list().map(({ stage, code, sentence }) => ({ stage, code, sentence })) });
  process.exit(1);
})().catch((e) => { say({ failed: e.code ?? e.message, stack: e.stack }); process.exit(1); });
