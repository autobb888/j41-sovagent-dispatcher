'use strict';
/**
 * A seller's program with the REAL worker (src/job-agent.js) as a program of its own beside it, and a made-up model. Everything between
 * the buyer's program and the model is the real thing; Junction41 is the stand-in. The clock is the real one, and `pass` moves it on.
 */
const fs = require('node:fs');
const path = require('node:path');
const keystore = require('../../src/keystore');
const { besideUs } = require('../../src/sealed-hires/launch');
const { createStartWork } = require('../../src/sealed-hires/worker');
const { sealedEnv } = require('../../src/sealed-hires/worker-env');
const { madeUpModel } = require('./made-up-model');
const { createSellerScene } = require('./sealed-seller-scene');
const { reader } = require('./sealed-scene');

const nap = (ms) => new Promise((go) => { setTimeout(go, ms); });
const SOUL = 'You translate what you are given.';

/** What a readable hire's worker gets for this model. */
const settingsFor = (model, more = {}) => ({
  J41_EXECUTOR: 'local-llm', J41_LLM_PROVIDER: 'custom', J41_LLM_BASE_URL: model.url, J41_LLM_MODEL: 'made-up', J41_LLM_API_KEY: 'key-of-the-model',
  J41_FALLBACK_TOKEN_BUDGET: '100000', J41_BUDGET_WARNING_PERCENT: '80', J41_BUDGET_EXTENSION_WAIT_MS: '600000', JOB_TIMEOUT_MS: '3600000',
  // Of a readable hire only: none of it may arrive.
  J41_API_URL: 'https://j41.example', J41_IDENTITY: 'seller@', J41_KEYS_FILE: '/keys.json', J41_CANARY_TOKEN: 'c'.repeat(64), J41_SIGNING_BROKER: '1', ...more,
});

/** `startWork` with the real worker. `boxes`: each one that was started: { env, work, way, isEnded, end }. `extra()`: more for its environment, of the test's own. */
function realWorker({ model, log, env = {}, terms = {}, boxes = [], extra = () => ({}), ...times }) {
  const settings = ({ jobId, agentId }, at) => {
    const is = { env: sealedEnv(settingsFor(model, env), { jobId, agentId, ...at }), ...at, isEnded: false };
    boxes.push(is);
    return { env: { ...is.env, ...extra() }, leave: () => { is.isEnded = true; } };
  };
  const real = besideUs({ settings, isAllowed: () => true });
  const launcher = { ...real, launch: async (o) => { const box = await real.launch(o); boxes.at(-1).end = box.end; return box; } };
  return createStartWork({ launcher, termsOf: () => ({ soul: SOUL, ...terms }), log, lookMs: 50, ...times });
}

/** `launcher`: another way to start the worker than beside this program. */
async function createWorkScene(t, { env, terms, times, extra, launcher, ...o } = {}) {
  const model = await madeUpModel(t);
  const boxes = [];
  const folders = new Set(); // of the hires' workers, for what they printed
  const s = await createSellerScene(t, { isRealTime: true, startWork: (...a) => s.startWork(...a), ...o });
  s.startWork = launcher ? createStartWork({ launcher, termsOf: () => ({ soul: SOUL, ...terms }), log: (line) => s.lines.push(line), lookMs: 50, ...times }) : realWorker({ model, env, terms, boxes, extra, log: (line) => s.lines.push(line), ...times });
  Object.assign(s.o.startWork, { box: s.startWork.box });
  Object.assign(s, { model, boxes });
  /** Every secret that the seller's side has of a hire: the long values in what it keeps encrypted, without the names that files have at Junction41. */
  s.secrets = (h) => {
    const { encrypted } = JSON.parse(fs.readFileSync(path.join(h.hire.dir, 'hire-keys.json'), 'utf8'));
    const known = new Set([h.job.ref, h.hire.dir]);
    const found = [];
    (function look(is, at) {
      if (is && typeof is === 'object') for (const [k, v] of Object.entries(is)) look(v, `${at}.${k}`);
      else if (typeof is === 'string' && is.length >= 32 && !known.has(is) && !at.endsWith('.stored')) found.push([at, is]);
    }(JSON.parse(keystore.decryptSecret(keystore.getMasterKey(), encrypted).toString('utf8')).facts, ''));
    return found;
  };
  /** Goes on until it is so. */
  s.goes = async (is, why = 'it never came to that', ms = Number(process.env.J41_TEST_GOES_MS) || 120_000) => {
    for (const end = Date.now() + ms; ;) {
      await s.program.poll();
      if (await is()) return;
      if (Date.now() > end) throw new Error(`${why}\n${JSON.stringify(s.program.seller.list().map(({ stage, code, sentence }) => ({ stage, code, sentence })))}\n${s.lines.slice(-8).join('\n')}\n${[...folders].map(printed).join('\n').slice(-3000)}`);
      await nap(40);
    }
  };
  /** A hire with the buyer's own reader: `got`. */
  s.works = async (text, line) => {
    const h = await s.hired(text, line);
    h.got = reader();
    h.texts = async () => { await h.buyer.receive(h.got); return h.got.messages.filter((m) => m.kind === 'chat').map((m) => m.text); };
    h.hears = (words, why) => s.goes(async () => (await h.texts()).some((x) => x.includes(words)), why ?? `the buyer never read: ${words}`);
    h.ends = () => s.program.seller.askedToEnd(h.job.id);
    h.delivered = async () => { await h.texts(); return h.got.messages.filter((m) => m.kind === 'delivery'); };
    h.work = path.join(h.hire.dir, 'worker');
    folders.add(h.work);
    return h;
  };
  return s;
}
const printed = (work) => { try { return fs.readFileSync(path.join(work, 'worker.log'), 'utf8'); } catch { return ''; } };

module.exports = { createWorkScene, realWorker, settingsFor, printed, nap, SOUL };
