'use strict';
/**
 * The real worker of a sealed hire, killed (SIGKILL) at every one of its steps, while its dispatcher goes on: it is started again, the
 * buyer gets every answer once and the work once, and the model isn't asked a second time for an answer that was on the disk.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createWorkScene, nap } = require('./helpers/sealed-work-scene');

/** `KILL_EVERY=1` for each step; as it is every ninth, so that it takes a minute or two. `KILL_FROM`: the first one (at 4 it has a message in its log, and nothing else). */
const EVERY = Number(process.env.KILL_EVERY) || 9;

/** Every answer of the model that is on the worker's disk now. */
function answersIn(work) {
  const found = new Set();
  for (const e of fs.readdirSync(work, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || e.name.startsWith('worker.log')) continue;
    let text = '';
    try { text = fs.readFileSync(path.join(e.parentPath, e.name), 'utf8'); } catch { /* it went just now */ }
    for (const [, asked] of text.matchAll(/Answer to: ((?:Order|Question) \d+)/g)) found.add(asked);
  }
  return found;
}

test('killed at each step of a hire', { timeout: 5_400_000 }, async (t) => {
  let killAt = 0;
  const count = {};
  const s = await createWorkScene(t, { extra: () => ({ NODE_OPTIONS: `--require ${JSON.stringify(path.join(__dirname, 'helpers', 'kill-at.js'))}`, KILL_AT: String(killAt), KILL_STEPS_IN: count.file }) });
  count.file = path.join(s.root, 'steps');
  let killed = 0;
  for (let n = 1, at = Number(process.env.KILL_FROM) || 4; ; n += 1, at += EVERY) {
    const [order, question] = [`Order ${n}`, `Question ${n}`];
    fs.rmSync(count.file, { force: true });
    killAt = at;
    const before = s.boxes.length;
    const h = await s.works(`${order}.`);
    const box = s.boxes[before];
    killAt = 0; // only the first one is killed
    let known = null;
    const asked = (what) => s.model.prompts.filter((p) => p.asked.includes(what)).length;
    /** Its first worker is dead: what was on the disk then, and how often the model had been asked. The next one starts at once. */
    const watch = () => {
      if (known || !box.isEnded || fs.existsSync(count.file)) return;
      known = new Map([...answersIn(box.work)].map((what) => [what, asked(what)]));
      killed += 1;
    };
    const goes = (is, why) => s.goes(async () => { watch(); if (known) s.pass(61_000); return is(); }, `killed at ${at}: ${why}`, 40_000);
    await h.buyer.say({ id: 'q', kind: 'chat', text: `${question}?` });
    await goes(async () => (await h.texts()).some((x) => x.includes(`Answer to: `) && x.includes(question)), 'no answer to the question');
    await h.ends();
    await goes(() => h.job.status === 'delivered', 'no delivery');
    await goes(() => s.boxes.at(-1).isEnded, 'it stayed');

    const texts = await h.texts();
    assert.equal(texts.filter((x) => x.includes(`Answer to: ${order}`)).length, 1, `killed at ${at}: ${texts.join(' / ')}`);
    assert.equal(texts.filter((x) => x.includes(question)).length, 1, `killed at ${at}: ${texts.join(' / ')}`);
    assert.equal(texts.length, new Set(texts).size, `killed at ${at}: ${texts.join(' / ')}`);
    assert.deepEqual([(await h.delivered()).length, h.job.deliveries], [1, 1], `killed at ${at}`);
    assert.match((await h.delivered())[0].text, new RegExp(`${order}|${question}`));
    for (const [what, times] of known ?? []) assert.equal(asked(what), times, `killed at ${at}: the answer to ${what} was there, and the model was asked again`);
    h.job.status = 'completed';
    await s.goes(() => s.j41.attestations.length === n);
    if (!known) {
      t.diagnostic(`killed at ${killed} of ${fs.readFileSync(count.file, 'utf8')} steps`);
      assert.ok(killed > 3);
      return;
    }
    await nap(10);
  }
});
