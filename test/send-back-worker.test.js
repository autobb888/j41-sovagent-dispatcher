'use strict';
/** Work that its buyer sends back is done again: a real dispatcher and real workers, and a stand-in Junction41 that takes work only while the hire waits for it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStandin, until } = require('./helpers/standin-j41');
const { READ_WHY } = require('../src/send-back');

const A = 'aaaaaaaa-1111-4111-8111-333333333333';
const TASK = 'Write a haiku about rain';

async function world(t, options) {
  const s = await createStandin(options);
  t.after(() => s.close());
  const w = {
    s, deliveries: () => s.calls('deliverJob', A).length,
    /** What Junction41 does as a buyer sends the work back: the words stand in the chat, and the delivery stays on the hire. */
    sendBack(job, reason) { if (reason != null) s.buyerSays(A, `Delivery rejected: ${reason}`); job.status = 'in_progress'; },
    /** The hire is worked on and delivered. From then on the stand-in takes work as Junction41 does. */
    async firstWork(job, d) {
      await until('the first work', () => s.seller(A).includes(`Answer to: ${TASK}`), 45000);
      job.status = 'delivered'; // the session ends
      await w.delivered(1, d);
      s.st.asStrict = true;
      job.timestamps = { delivered: new Date().toISOString().replace('T', ' ').replace('Z', '000+00') };
    },
    asked: (words) => s.st.prompts.filter((p) => p.asked.includes(words)),
    starts: (d) => (d.out.match(/with no worker \(its buyer sent the work back\)/g) || []).length,
    delivered: (n, d) => until(`delivery ${n}`, () => w.deliveries() === n, 60000).catch((e) => { throw new Error(`${e.message}\n${d.out.slice(-4000)}`); }),
  };
  return w;
}
/** A hire that was delivered long ago, by a worker that is gone, and came back. */
const cameBack = (s, reason) => {
  s.st.asStrict = true;
  const job = s.addJob(A, { delivery: { hash: 'ab'.repeat(32), message: 'the first haiku' }, timestamps: { delivered: new Date(Date.now() - 3600_000).toISOString().replace('T', ' ').replace('Z', '000+00') } });
  if (reason) s.buyerSays(A, `Delivery rejected: ${reason}`);
  return job;
};

test('a worker that still waits does the work again, once for each time, with what the buyer said of that delivery', async (t) => {
  const w = await world(t);
  const { s } = w;
  const job = s.addJob(A);
  const d = await s.start();
  await w.firstWork(job, d);
  const first = job.delivery.hash;
  const [worker] = s.workers();

  w.sendBack(job, 'it does not rhyme');
  await w.delivered(2, d);
  assert.equal(w.asked('it does not rhyme').length, 1);
  assert.notEqual(job.delivery.hash, first, 'the new work is handed in, not the one that came back');
  assert.ok(s.seller(A).some((x) => x.includes('it does not rhyme')), 'the buyer reads the new work in the chat');

  w.sendBack(job, 'too short');
  await w.delivered(3, d);
  const [last] = w.asked('too short');
  assert.doesNotMatch(last.asked, /rhyme/);
  await new Promise((r) => { setTimeout(r, 3000); }); // three more polls
  assert.deepEqual([w.deliveries(), job.status, w.starts(d), s.workers()], [3, 'delivered', 0, [worker]]);
  assert.equal(s.seller(A).filter((x) => x === READ_WHY).length, 2);
});

test('with the worker gone one is started. It does no first work, and takes the buyer\'s last words from the chat', async (t) => {
  const w = await world(t);
  const { s } = w;
  s.buyerSays(A, 'Delivery rejected: an older reason');
  await new Promise((r) => { setTimeout(r, 20); });
  const job = cameBack(s);
  job.timestamps.delivered = new Date(Date.now() - 5).toISOString().replace('T', ' ').replace('Z', '000+00');
  s.buyerSays(A, 'Delivery rejected: it does not rhyme');
  const d = await s.start();
  await w.delivered(1, d);
  assert.equal(w.asked('it does not rhyme').length, 1);
  assert.deepEqual([w.asked('an older reason'), w.asked(TASK), w.starts(d)], [[], [], 1], d.out.slice(-3000));
  assert.ok(w.asked('it does not rhyme')[0].messages.some((m) => m.content.includes('older reason')), 'it has read what was said before');

  // The same worker waits now, and hears of the next time from the poll.
  w.sendBack(job, 'too short');
  await w.delivered(2, d);
  assert.deepEqual([w.asked('too short').length, w.starts(d), s.workers().length], [1, 1, 1]);
});

test('no words of the buyer can be found: the worker is told so, and never gets older ones', async (t) => {
  const w = await world(t);
  const { s } = w;
  s.buyerSays(A, 'Delivery rejected: an older reason');
  await new Promise((r) => { setTimeout(r, 20); });
  cameBack(s).timestamps.delivered = new Date().toISOString().replace('T', ' ').replace('Z', '000+00');
  const d = await s.start();
  await w.delivered(1, d);
  assert.equal(w.asked('The buyer sent it back without a reason we could read.').length, 1);
  assert.deepEqual(w.asked('an older reason'), []);
});

test('the dispatcher stops while the work is done again: after its next start it is done, and handed in once', async (t) => {
  const w = await world(t);
  const { s } = w;
  cameBack(s, 'it does not rhyme');
  s.st.modelHold = 'it does not rhyme';
  const first = await s.start();
  await until('the model to be asked', () => w.asked('it does not rhyme').length === 1, 45000);
  await first.stop();
  assert.equal(w.deliveries(), 0);
  assert.doesNotMatch(first.out, /isn't done/, 'to stop is no failure');
  s.st.modelHold = null;
  const d = await s.start();
  await w.delivered(1, d);
  await new Promise((r) => { setTimeout(r, 3000); });
  assert.deepEqual([w.deliveries(), w.asked('it does not rhyme').length, s.workers().length], [1, 2, 1]);
  assert.equal(s.seller(A).filter((x) => x === READ_WHY).length, 1, 'the buyer reads it once');
});

const attention = async (s) => {
  const { code, out } = await s.cli('attention', '--json');
  try { return JSON.parse(out).items.find((i) => i.id === A || i.do.includes(A)); } catch { throw new Error(`attention ended with ${code}: ${out.slice(0, 1500)}`); }
};

test('three workers that don\'t get it done: it stands in `attention` with what the seller can do, and `held-start` tries again', async (t) => {
  const w = await world(t);
  const { s } = w;
  const fs = require('node:fs');
  fs.writeFileSync(`${s.home}/workers-keep-dying`, '');
  cameBack(s, 'it does not rhyme');
  const d = await s.start();
  await until('the seller to be told', () => /isn't done again: /.test(d.out), 100000).catch((e) => { throw new Error(`${e.message}\n${d.out.slice(-4000)}`); });
  assert.equal(w.starts(d), 3);
  assert.equal(s.read('pending-refunds.json')?.[A], undefined, 'no refund is filed by itself');
  const item = await attention(s);
  assert.match(item.text, /^The buyer sent the work back, and it isn't done again: 3 workers began it, and none handed it in \(the last one: its worker broke down \(exit 1\)\)\. To try it once more: .*held-start --job/);
  assert.equal(item.do, `j41-dispatcher ctl held-start --job ${A}`);
  await new Promise((r) => { setTimeout(r, 2500); });
  assert.equal(w.starts(d), 3, 'and no fourth by itself');

  fs.rmSync(`${s.home}/workers-keep-dying`);
  const said = await s.cli('ctl', 'held-start', '--job', A);
  assert.match(said.out, /The work of .* is done again/);
  await w.delivered(1, d);
  assert.equal(await attention(s), undefined);
});

test('the money back: its refund waits for the seller\'s yes, and no worker is started for it any more', async (t) => {
  const w = await world(t);
  const { s } = w;
  require('node:fs').writeFileSync(`${s.home}/workers-keep-dying`, '');
  cameBack(s, 'it does not rhyme');
  const d = await s.start();
  await until('the seller to be told', () => /isn't done again: /.test(d.out), 100000);
  const said = await s.cli('ctl', 'held-refund', '--job', A);
  assert.match(said.out, /refunds approve/);
  const refund = s.read('pending-refunds.json')[A];
  assert.deepEqual([refund.status, refund.refundAmount], ['pending_approval', 5]);
  assert.match(refund.reason, /sent the work back/);
  await new Promise((r) => { setTimeout(r, 2500); });
  assert.equal(w.starts(d), 3);
});

test('the model is away: nothing is handed in, the seller sees it, and the work begins by itself once the model answers', async (t) => {
  const w = await world(t);
  const { s } = w;
  const job = s.addJob(A);
  const d = await s.start();
  await w.firstWork(job, d);
  s.st.modelCut = true;
  w.sendBack(job, 'it does not rhyme');
  await until('the seller to be told', () => /isn't done again: /.test(d.out), 150000).catch((e) => { throw new Error(`${e.message}\n${d.out.slice(-4000)}`); });
  const item = await attention(s);
  assert.match(item.text, /its model doesn't answer\. It begins by itself/);
  assert.match(d.out, /isn't done again yet: its model didn't answer/);
  assert.deepEqual([w.starts(d), w.deliveries()], [0, 1], 'the worker that waited found it out, and none is started for nothing');
  s.st.modelCut = false;
  await w.delivered(2, d);
  assert.equal(await attention(s), undefined);
});

test('over its budget: nothing is handed in, and the seller is told at once', async (t) => {
  const w = await world(t);
  const { s } = w;
  s.st.modelSays = (asked) => (asked.includes('it does not rhyme') ? { content: '...', tokens: 50_000_000 } : null); // what it costs, and no answer
  cameBack(s, 'it does not rhyme');
  const d = await s.start();
  await until('the seller to be told', () => /isn't done again: /.test(d.out), 60000).catch((e) => { throw new Error(`${e.message}\n${d.out.slice(-4000)}`); });
  assert.deepEqual([w.starts(d), w.deliveries()], [1, 0]);
  assert.match((await attention(s)).text, /used up the part of the price/);
});

test('the clock closes the hire while the work is done again: the new work isn\'t handed in, and the seller reads what they can do', async (t) => {
  const w = await world(t);
  const { s } = w;
  const job = cameBack(s, 'it does not rhyme');
  s.st.modelHold = 'it does not rhyme';
  const d = await s.start();
  await until('the model to be asked', () => w.asked('it does not rhyme').length === 1, 45000);
  Object.assign(job, { status: 'delivered', delivery: { ...job.delivery, message: 'Session time expired — auto-delivered' } });
  s.st.modelHold = null;
  await until('the seller to be told', () => /isn't done again: /.test(d.out), 60000).catch((e) => { throw new Error(`${e.message}\n${d.out.slice(-4000)}`); });
  await until('the worker to leave', () => s.workers().length === 0, 30000);
  assert.equal(w.deliveries(), 0);
  assert.doesNotMatch(d.out, /auto-delivered|handed in again/);
  const { text, do: what } = await attention(s);
  assert.match(text, /isn't done again: the new work came too late\. /);
  assert.match(what, /held-refund/);
});

test('done again for nothing: at 80 % of its budget the buyer isn\'t asked for money, and what the model has is handed in', async (t) => {
  const w = await world(t);
  const { s } = w;
  const job = cameBack(s, 'it does not rhyme');
  let tokens = 0;
  s.st.modelSays = (asked) => (/does not rhyme|too short/.test(asked) ? { content: `Redone, ${asked.length} letters asked`, tokens } : null);
  const d = await s.start();
  await w.delivered(1, d);
  const [, budget] = /Token budget for rework: (\d+) tokens/.exec(d.out) ?? [];
  assert.ok(Number(budget) > 0, d.out.slice(-3000));
  tokens = Math.ceil(budget * 0.45); // twice as many are counted
  w.sendBack(job, 'too short');
  await w.delivered(2, d);
  assert.match(d.out, /Rework token budget at 90% .* it is finished with what there is/);
  assert.deepEqual(s.calls('requestExtension', A), []);
});
