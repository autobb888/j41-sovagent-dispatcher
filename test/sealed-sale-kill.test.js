'use strict';
/**
 * The seller of data in a sealed hire, killed (SIGKILL) at each of its steps and started again: with the first delivery, and with the one after a complaint.
 * Junction41 has one yes and one delivery each time, and the buyer can open it.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createSaleScene, RED, rowsTo } = require('./helpers/sealed-sale-scene');

const CHILD = path.join(__dirname, 'helpers', 'sealed-sale-child.js');
/** `KILL_EVERY=1` for each step; as it is every seventh, so that it takes a minute or two. */
const EVERY = Number(process.env.KILL_EVERY) || 7;
const RED_ROWS = rowsTo(40).split('\n').filter((l) => l.includes('"red"')).map((l) => `${l}\n`).join('');

async function live(s, { job }, until, killAt = 0) {
  const child = spawn(process.execPath, [CHILD, JSON.stringify({ root: s.root, url: s.url, agent: s.agent, identity: s.identity, jobId: job.id, until, killAt })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (x) => { said += x; });
  const [code, signal] = await once(child, 'close');
  return { code, signal, said, events: said.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.event).map((l) => l.event) };
}

/** Both folders and what Junction41 has of the job, put back to where they are now. */
function snapshot(s, { job }) {
  const folders = [s.agentDir, path.join(s.root, 'buyer')];
  for (const f of folders) { fs.rmSync(`${f}.before`, { recursive: true, force: true }); fs.cpSync(f, `${f}.before`, { recursive: true, verbatimSymlinks: true }); }
  const was = structuredClone(job);
  return () => {
    for (const f of folders) { fs.rmSync(f, { recursive: true, force: true }); fs.cpSync(`${f}.before`, f, { recursive: true, verbatimSymlinks: true }); }
    for (const k of Object.keys(job)) delete job[k];
    Object.assign(job, structuredClone(was));
    for (const parts of Object.values(job.stored)) for (const p of parts.values()) p.bytes = Buffer.from(p.bytes);
  };
}

async function killEverywhere(t, s, o, until, first, check) {
  const back = snapshot(s, o);
  let killed = 0;
  for (let killAt = first; ; killAt += EVERY) {
    back();
    const one = await live(s, o, until, killAt);
    const why = `delivery ${until}, killed at ${killAt}`;
    if (one.signal !== 'SIGKILL') {
      assert.equal(one.code, 0, one.said);
      await check('not killed', one.events);
      t.diagnostic(`delivery ${until}: killed at ${killed} of ${killAt} steps`);
      assert.ok(killed > 3);
      return;
    }
    killed += 1;
    const two = await live(s, o, until);
    assert.equal(two.code, 0, `${why}: ${one.said}${two.said}`);
    await check(why, [...one.events, ...two.events]);
    // A third one has nothing to send.
    const before = s.j41.hits.length;
    await live(s, o, until);
    assert.deepEqual(s.j41.hits.slice(before).filter((h) => h.method !== 'GET' && h.path.startsWith('/v1/jobs/')), [], why);
  }
}

test('killed at each step of a sale, and started again', { timeout: 5_400_000 }, async (t) => {
  const s = await createSaleScene(t);
  const o = await s.order({ question: RED });
  const { job } = o;
  await s.program.service.stop();
  const frames = () => job.entries.filter((e) => e.frame).length;

  await killEverywhere(t, s, o, 1, 1, async (why, events) => {
    assert.deepEqual([job.status, job.sale.stage, job.sales, frames()], ['accepted', 'sealed', 1, 1], why);
    await s.opened(s.reopened(o), { isPaid: false });
    assert.ok(events.filter((e) => e === 'job.accepted').length <= 1, `${why}: ${events}`);
  });
  s.j41.release(job.id);
  s.j41.askAgain(job.id);

  await killEverywhere(t, s, o, 2, 2, async (why) => {
    assert.deepEqual([job.status, job.sale.deliveryNumber, job.sales, frames()], ['delivered', 2, 2, 2], why);
    assert.equal((await s.opened(s.reopened(o))).content.toString(), RED_ROWS, why);
  });
});
