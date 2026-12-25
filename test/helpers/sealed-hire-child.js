'use strict';
// One side of a sealed hire as a program of its own, for the tests that kill it and that let two work at once. `killAt`: it ends
// with SIGKILL right before its n-th step: a file gets its name or goes away, a lock is taken or let go, a request leaves. What
// happens between two steps leaves no trace outside, so these are all the states that a kill can leave.
// It prints lines of JSON, and at its end how many steps there were and how much memory it took at the most.
// `guard`: the address and key of a SovGuard of its own, which looks at all that comes in. `killAfterAnswer`: it ends right when the
// n-th answer of SovGuard is there, before anything is done with it.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { work, killAt = 0, guard = null, killAfterAnswer = 0, ...o } = JSON.parse(process.argv[2]);
let steps = 0;
const step = () => { if (++steps === killAt) process.kill(process.pid, 'SIGKILL'); };
const isMine = (p) => typeof p === 'string' && p.startsWith(o.root);
for (const [on, name] of [[fs, 'renameSync'], [fs, 'rmSync'], [fs, 'linkSync'], [fs, 'unlinkSync'], [fsp, 'rename']]) {
  const real = on[name];
  on[name] = function counted(...args) {
    if (isMine(args[0])) step();
    return real.apply(this, args);
  };
}
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => { step(); return realFetch(...args); };

const { sideOf, signedBy, unlock, BUYER, SELLER, LINE } = require('./sealed-scene');
const { createLoop } = require('../../src/sealed-hires/loop');
const { createAsker } = require('../../src/sealed-hires/sovguard-ask');

const say = (what) => process.stdout.write(`${JSON.stringify(what)}\n`);
const me = o.name === 'buyer' ? BUYER : SELLER;
const until = (ms) => new Promise((r) => { setTimeout(r, ms); });
unlock(o.root);
const settings = () => ({ selling: { kind: 'own', ...guard }, buying: { kind: 'own', ...guard }, onDown: 'hold', otherSide: 'any', agents: new Map() });
const ask = guard && createAsker({ network: 'verustest', agentId: o.name, settings, dir: o.root });
let answers = 0;
const lookAt = async (q) => {
  const said = await ask(q);
  if (said.result !== 'not_checked' && ++answers === killAfterAnswer) process.kill(process.pid, 'SIGKILL'); // one that came too late is none
  return said;
};
const sealed = sideOf({ ...o, ...(guard && { lookAt }), iAddress: me, now: Date.now, lines: { push: (line) => say({ log: line }) } });
const post = async (body) => (await (await fetch(`${o.url}/v1/jobs`, { method: 'POST', headers: { cookie: `verus_session=${me}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()).data;

/** What came, written down as a worker's inbox would: on the disk before the promise resolves. */
const inbox = {
  message: async (m) => {
    fs.appendFileSync(path.join(o.root, `${o.name}.inbox`), `${JSON.stringify([m.kind, m.text, m.repeated, m.commit])}\n`, { flush: true });
  },
  event: async () => {},
  notice: async (n) => say({ notice: n.code }),
};

/** SovGuard gave no answer in time. A busy machine can do that, and a dispatcher asks again after a while (loop.js); every other reason ends the program here. */
const NO_ANSWER = /^SOVGUARD_NOT_CHECKED \((?:no_answer|too_late)\)$/;
const TRIES = 5;

const WORKS = {
  /** A seller's program: it takes what is there, answers, sends a file and delivers. After a restart it begins again. */
  async seller() {
    const hire = sealed.open(o.ref);
    const { code } = await hire.receive(inbox);
    if (code) throw new Error(code);
    await hire.say({ id: 'answer', kind: 'chat', text: 'answer' });
    const { hash } = await hire.sendFiles({ id: 'files', files: [{ path: o.file, name: 'result.txt', type: 'text/plain' }] });
    const last = await hire.say({ id: 'delivery', kind: 'delivery', text: 'done', about: { manifest: hash } });
    if (!last.sent) throw new Error(last.why);
  },
  /** A buyer's command: orders, or goes on with the order that is there. */
  async order() {
    const [before] = sealed.list();
    const hire = before ? sealed.open(before.ref) : await sealed.order({ text: 'The order.', to: SELLER, intakeKey: revive(o.intakeKey), line: { ...LINE, ts: 1_800_000_000 } });
    if (!hire.kept().signature) await hire.keep({ signature: signedBy(BUYER, hire.line) });
    const { id } = await post(hire.order());
    await hire.setJob(id);
  },
  async lose() { await sealed.lose({ ref: o.ref, jobId: o.jobId }); },
  /** Somebody's commands, one after the other. */
  async says() {
    const hire = sealed.open(o.ref);
    for (let i = 0; i < o.count; i++) await hire.say({ id: `${o.as}-${i}`, kind: 'chat', text: `${o.as}-${i}` });
  },
  /** Somebody's notes of their own, one after the other. */
  async keeps() {
    const hire = sealed.open(o.ref);
    for (let i = 0; i < o.count; i++) await hire.keep({ [`${o.as}-${i}`]: i });
  },
  /** All that is there, with its files in `into`. What has to wait is said with its reason. */
  async getsAll() {
    const hire = sealed.open(o.ref);
    for (let left = TRIES - 1; ; left--) {
      let ofFile = null;
      const { code } = await hire.receive({ ...inbox, message: async (m) => {
        try { for (const file of m.files ?? []) await hire.getFile({ file, into: o.into }); } catch (e) { ofFile = e; throw e; }
        await inbox.message(m);
      } });
      if (!code) return;
      const is = ofFile ?? (await hire.notes()).waits;
      const waits = `${is?.code ?? code} (${is?.why ?? is?.message ?? code})`;
      say({ waits });
      if (!left || !NO_ANSWER.test(waits)) throw new Error(waits);
      await until(1000);
    }
  },
  /** A running dispatcher, for a while. */
  async loop() {
    const loop = createLoop({ sovagents: () => [sealed], handlers: () => inbox, log: (line) => say({ log: line }), firstWaitMs: 50 });
    for (const end = Date.now() + o.forMs; Date.now() < end; await until(100)) await loop.tick();
    await loop.tick();
    await loop.stop();
  },
  async files() {
    const hire = sealed.open(o.ref);
    if (o.file) say({ sent: (await hire.sendFiles({ id: path.basename(o.file), files: [{ path: o.file, name: 'large' }] })).sent });
    else await hire.receive({ ...inbox, message: async (m) => { for (const file of m.files ?? []) say({ path: (await hire.getFile({ file, into: o.into })).path }); } });
  },
};
const revive = (key) => Object.fromEntries(Object.entries(key).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('hex:') ? new Uint8Array(Buffer.from(v.slice(4), 'hex')) : v]));

let most = 0;
const timer = setInterval(() => { most = Math.max(most, process.memoryUsage().rss); }, 10);
const before = process.memoryUsage().rss;
WORKS[work]().then(() => {
  clearInterval(timer);
  say({ steps, grewMB: Math.round((most - before) / 1e6) });
  process.exit(0);
}, (e) => { say({ failed: e.code ?? e.message, stack: e.stack }); process.exit(1); });
