'use strict';
/**
 * The seller's whole way through a hire, by a program that is killed (SIGKILL) at every one of its steps and started again: taking the
 * order, a question and a request for more, a delivery with a file, a second one after it was sent back, the answer to a dispute.
 * Each thing is there once for Junction41 and for the buyer, and the worker has everything.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { parseDeliver } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createSellerScene, BUYER } = require('./helpers/sealed-seller-scene');
const { madeUpModel } = require('./helpers/made-up-model');
const { reader } = require('./helpers/sealed-scene');
const { createOrdersBook } = require('../src/sealed-hires/orders-book');

const CHILD = path.join(__dirname, 'helpers', 'sealed-seller-child.js');
/** `KILL_EVERY=1` for each step; as it is every twelfth, beginning with another one in each part, so that it takes a few minutes. */
const EVERY = Number(process.env.KILL_EVERY) || 12;

async function run(s, job, work, killAt = 0, more = {}) {
  s.clock.at = Date.now(); // the program's clock is the real one, and Junction41 looks at the times in what it signs
  const child = spawn(process.execPath, [CHILD, JSON.stringify({ root: s.root, url: s.j41.url, jobId: job.id, work, killAt, ...more })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (x) => { said += x; });
  const [code, signal] = await once(child, 'close');
  return { code, signal, said };
}

/** Puts the seller's folder, the worker's notes and what Junction41 has of the job back to where they are now. */
function snapshot(s, job) {
  const files = ['seller', 'worker.jsonl'].map((f) => path.join(s.root, f));
  for (const f of files) { fs.rmSync(`${f}.before`, { recursive: true, force: true }); if (fs.existsSync(f)) fs.cpSync(f, `${f}.before`, { recursive: true }); }
  const was = structuredClone(job);
  return () => {
    for (const f of files) { fs.rmSync(f, { recursive: true, force: true }); if (fs.existsSync(`${f}.before`)) fs.cpSync(`${f}.before`, f, { recursive: true }); }
    for (const k of Object.keys(job)) delete job[k];
    Object.assign(job, structuredClone(was));
  };
}

let first = 0;
/** `more`: goes to the program. `between(why)`: it is dead now. */
async function killEverywhere(t, s, job, work, check, { more, before = () => {}, between = () => {} } = {}) {
  const back = snapshot(s, job);
  let killed = 0;
  first = (first % EVERY) + 1;
  for (let killAt = first; ; killAt += EVERY) {
    back();
    before();
    const one = await run(s, job, work, killAt, more);
    if (one.signal !== 'SIGKILL') {
      assert.equal(one.code, 0, `${work}: ${one.said}`);
      await check(`${work}, not killed`);
      t.diagnostic(`${work}: killed at ${killed} of ${killAt} steps`);
      assert.ok(killed > 1, work);
      return;
    }
    killed += 1;
    between();
    const two = await run(s, job, work, 0, more);
    assert.equal(two.code, 0, `${work}, killed at ${killAt}: ${two.said}`);
    await check(`${work}, killed at ${killAt}`);
  }
}

test('killed at each step of a hire, and started again', { timeout: 5_400_000 }, async (t) => {
  const s = await createSellerScene(t);
  const { mine, job } = await s.buy('Translate this.');
  fs.writeFileSync(path.join(s.root, 'result.txt'), 'the result');
  await s.program.stop();
  const worker = () => fs.readFileSync(path.join(s.root, 'worker.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const frames = () => job.entries.filter((e) => e.frame).length;
  const events = () => job.entries.filter((e) => e.event).map((e) => e.event);
  /** The text of the delivery that the signed line names. */
  const delivered = async () => (await hireNow().find(parseDeliver(job.delivery.text).delivery)).text;
  const hireNow = () => s.again('seller').open(mine.ref);

  await killEverywhere(t, s, job, 'take', async (why) => {
    const hire = hireNow();
    assert.deepEqual([job.status, job.accept.text, job.accept.signature], ['accepted', hire.answer().text, hire.answer().signature], why);
    assert.throws(() => createOrdersBook({ agentDir: path.join(s.root, 'seller') }).look({ ref: mine.ref, ts: hire.facts().ts, jobId: 'another' }), { code: 'HIRE_ORDER_USED' }, why);
  });
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  s.j41.pay(job.id);

  await killEverywhere(t, s, job, 'ask', async (why) => {
    assert.deepEqual([frames(), job.extensions.map((r) => r.amount)], [2, ['0.5']], why);
    assert.ok(worker().every(([what, text]) => what === 'start' && text === 'Translate this.'), why);
  });
  await mine.say({ id: 'a', kind: 'chat', text: 'Formal.' });
  s.j41.pay(job.id, job.extensions[0]);

  const isOnce = (what, name) => new Set(worker().filter((l) => l[0] === what && l[1] === name).map((l) => l[2])).size === 1;
  await killEverywhere(t, s, job, 'deliver', async (why) => {
    assert.deepEqual([job.status, frames(), events(), [...job.files.values()].map((f) => f.complete), await delivered()], ['delivered', 5, [], [true], 'Done.'], why);
    assert.ok(isOnce('message', 'Formal.') && isOnce('step', 'more'), `${why}: ${JSON.stringify(worker())}`);
  });
  const got = reader();
  await mine.receive(got);
  assert.deepEqual(got.messages.map((m) => [m.kind, m.text]), [['chat', 'Which tone?'], ['extension_reason', 'It is long.'], ['file', ''], ['delivery', 'Done.']]);
  await mine.say({ id: 'no', kind: 'rejection_reason', text: 'Too short.', about: { delivery: got.messages.at(-1).hash } });
  assert.equal((await s.asBuyer(job, 'reject-delivery')).error, undefined);

  const before = frames();
  await killEverywhere(t, s, job, 'again', async (why) => {
    assert.deepEqual([job.status, frames() - before, events(), await delivered()], ['delivered', 1, ['delivery_rejected'], 'Better.'], why);
    assert.ok(isOnce('step', 'again'), why);
  });
  s.j41.dispute(job.id, BUYER, 'signed');

  await killEverywhere(t, s, job, 'dispute', async (why) => {
    assert.deepEqual([job.dispute.action, job.dispute.refund_percent, frames() - before, events().at(-1)], ['refund', 40, 2, 'dispute_answered'], why);
    assert.equal(createOrdersBook({ agentDir: path.join(s.root, 'seller') }).answer(mine.ref).refundPercent, 40, why);
  });
  const end = reader();
  await mine.receive(end);
  assert.deepEqual(end.messages.map((m) => [m.kind, m.text]), [['delivery', 'Better.'], ['dispute_response', 'Refund: 40 %.\n\nSorry.']]);
});

test('the same with the real worker: the dispatcher is killed at each step, its worker ends with it, and both begin again', { timeout: 5_400_000 }, async (t) => {
  const s = await createSellerScene(t);
  const model = await madeUpModel(t);
  const { mine, job } = await s.buy('Translate this.');
  await s.program.poll();
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  await s.program.stop();
  s.j41.pay(job.id);
  await mine.say({ id: 'q', kind: 'chat', text: 'Which tone?' });
  const work = path.join(s.root, 'seller', 'sealed-hires', mine.ref, 'worker');
  /** The worker lives a moment longer than its dispatcher: a file may go while this reads. */
  const textOf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
  /** What the model said and is on the disk, whichever file it is in. */
  const isThere = (words) => fs.existsSync(work) && fs.readdirSync(work, { recursive: true, withFileTypes: true })
    .some((e) => e.isFile() && !e.name.startsWith('worker.log') && textOf(path.join(e.parentPath, e.name)).includes(`Answer to: ${words}`));
  let known = null;
  await killEverywhere(t, s, job, 'whole', async (why) => {
    const texts = [];
    for (const e of job.entries.filter((x) => x.frame && x.by === job.seller)) texts.push((await s.again('seller').open(mine.ref).find(e.hash)).text);
    assert.deepEqual([job.status, job.deliveries], ['delivered', 1], why);
    assert.equal(texts.filter((x) => x === 'Answer to: Translate this.').length, 1, `${why}: ${texts.join(' / ')}`);
    assert.equal(texts.length, 4, `${why}: a greeting, two answers and the work: ${texts.join(' / ')}`);
    for (const [words, times] of known ?? []) assert.equal(model.asked(words), times, `${why}: the answer to "${words}" was there, and the model was asked again`);
  }, {
    more: { modelUrl: model.url },
    before: () => { model.prompts.length = 0; known = null; },
    between: () => { known = ['Translate this.', 'Which tone?'].filter(isThere).map((words) => [words, model.asked(words)]); },
  });
});
